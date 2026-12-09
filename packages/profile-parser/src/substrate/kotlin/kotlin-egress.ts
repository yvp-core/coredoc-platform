/**
 * Kotlin → backend egress (Retrofit, and the Ktor client at the end of this file), per spec §Egress.
 *
 * Endpoint DEFINITIONS come from the verb annotations on the functions of an emitted
 * interface/abstract class; the BASE PATH comes from the `Retrofit.Builder()….baseUrl(<expr>)`
 * reachable from a `create(<Iface>::class.java)` site. Only LITERAL segments of that expression
 * contribute — an identifier or a `BuildConfig` member contributes nothing, because a
 * half-invented prefix would join to the wrong backend route at link time. Two `create` sites
 * disagreeing yield an EMPTY base path (counted), never a coin flip.
 *
 * `serviceName` is DELIBERATELY '' (mirrors swift-egress and ruby-egress): a literal collides
 * with the linker's `unresolvableServices` set and every edge would be dropped. The workspace
 * mapper derives the service from the path prefix at link time.
 */
import type { ExternalCallEdge, HttpMethod, StableIdGenerator } from '@coredoc/core';
import {
  MAX_ANCESTOR_HOPS,
  MAX_CHAIN_HOPS,
  MAX_DESCENDANT_DEPTH,
  MAX_NESTED_DEPTH,
  type TsNode,
  annotationName,
  annotationArg,
  annotationsOf,
  argValue,
  bodyOf,
  calleeChain,
  propertyFacts,
  receiverTypeOf,
  callArgs,
  firstChildOfType,
  hasModifier,
  namedChildren,
  parameterFacts,
  functionName,
  stringValue,
} from './kotlin-cst.js';
import {
  type KotlinFileFacts,
  type KotlinFileLookup,
  type KotlinTypeDecl,
  indexKotlinFile,
} from './kotlin-declarations.js';
import type { KotlinTypeIndex } from './kotlin-resolve.js';

/** The Retrofit verb vocabulary. A profile's `egress.verbAnnotations` REPLACES this set. */
export const DEFAULT_VERB_ANNOTATIONS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'HTTP'];

const HTTP_METHODS = new Set<string>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export interface KotlinEndpoint {
  /** Method name on the interface. */
  name: string;
  method: HttpMethod;
  /** Path as written, `{x}` preserved. Absent when the endpoint is dynamic. */
  path?: string;
  /** No static path: a verb-only annotation, or an `@Url` parameter (D-8, EC-3). */
  dynamic: boolean;
}

export interface KotlinEgressResult {
  edges: ExternalCallEdge[];
  endpointsDefined: number;
  egressCallSites: number;
}

interface ApiInterface {
  decl: KotlinTypeDecl;
  endpoints: Map<string, KotlinEndpoint>;
  basePath: string;
}

// ---------------------------------------------------------------------------
// CST helpers (local: the sibling lanes need different slices of the same shapes)
// ---------------------------------------------------------------------------

function descendants(node: TsNode, type: string, depth = 0, out: TsNode[] = []): TsNode[] {
  if (depth > MAX_DESCENDANT_DEPTH) return out;
  if (node.type === type) out.push(node);
  for (const child of namedChildren(node)) descendants(child, type, depth + 1, out);
  return out;
}

/** The innermost declaration of `facts` whose node spans `node`. */
function owningDecl(facts: KotlinFileFacts, node: TsNode): KotlinTypeDecl | undefined {
  let best: KotlinTypeDecl | undefined;
  for (const decl of facts.declarations.values()) {
    if (decl.node.startIndex > node.startIndex || decl.node.endIndex < node.endIndex) continue;
    if (!best || decl.node.startIndex > best.node.startIndex) best = decl;
  }
  return best;
}

function annotationNamed(node: TsNode, name: string): TsNode | undefined {
  return annotationsOf(node).find((a) => annotationName(a) === name);
}

/**
 * The literal contribution of a `baseUrl(<expr>)` argument: the path part of a literal after any
 * `scheme://host`, the literal operands of a `+` chain, the literal `string_content` of a
 * template. Identifiers, `BuildConfig` members and call results contribute nothing.
 */
function literalSegments(node: TsNode | undefined, depth = 0): string {
  if (!node || depth > MAX_NESTED_DEPTH) return '';
  if (node.type === 'string_literal') {
    // NOT `kotlin-cst.stringValue`: an interpolated segment contributes NOTHING to a base URL,
    // where the shared reader renders it as `{expr}` to keep a path template joinable.
    let raw = '';
    for (const child of namedChildren(node)) {
      if (child.type === 'string_content') raw += child.text as string;
    }
    const scheme = raw.indexOf('://');
    if (scheme >= 0) {
      const slash = raw.indexOf('/', scheme + 3);
      return slash >= 0 ? raw.slice(slash) : '';
    }
    return raw;
  }
  if (node.type === 'additive_expression') {
    return namedChildren(node)
      .map((c) => literalSegments(c, depth + 1))
      .join('');
  }
  return '';
}

/**
 * The endpoint path resolved against the base URL with URL-REFERENCE semantics, which is what
 * Retrofit does (OkHttp `HttpUrl.resolve`): a path starting with `/` is ROOT-RELATIVE and
 * discards the base path entirely (`baseUrl("…/v1/")` + `@GET("/users")` → `/users`), while a
 * relative one appends to it (`@GET("users")` → `/v1/users`). Single-slashed, leading slash,
 * no trailing slash.
 */
export function joinPathTemplate(base: string, path: string): string {
  const resolved = path.startsWith('/') ? path : `/${base}/${path}`;
  const joined = resolved.replace(/\/{2,}/g, '/');
  const trimmed = joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
  return trimmed === '' ? '/' : trimmed;
}

// ---------------------------------------------------------------------------
// Endpoint definitions
// ---------------------------------------------------------------------------

function endpointOf(fn: TsNode, verbs: readonly string[]): KotlinEndpoint | undefined {
  const name = functionName(fn);
  if (!name) return undefined;
  for (const verb of verbs) {
    const ann = annotationNamed(fn, verb);
    if (!ann) continue;
    const isHttp = verb === 'HTTP';
    const method = (
      isHttp ? (stringValue(annotationArg(ann, 'method')) ?? '').toUpperCase() : verb.toUpperCase()
    ) as HttpMethod;
    if (!HTTP_METHODS.has(method)) return undefined; // an unknown verb is dropped
    const path = stringValue(isHttp ? annotationArg(ann, 'path') : annotationArg(ann, 0));
    const hasUrlParam = parameterFacts(fn).some((p) => p.annotations.some((a) => annotationName(a) === 'Url'));
    return { name, method, path: hasUrlParam ? undefined : path, dynamic: hasUrlParam || path === undefined };
  }
  return undefined;
}

/** An interface, or an abstract class, is an endpoint holder; a plain class is not. */
function isEndpointHolder(decl: KotlinTypeDecl): boolean {
  return decl.kind === 'interface' || (decl.kind === 'class' && hasModifier(decl.node, 'abstract'));
}

function collectEndpoints(facts: KotlinFileFacts, verbs: readonly string[]): Map<string, ApiInterface> {
  const out = new Map<string, ApiInterface>();
  for (const decl of facts.declarations.values()) {
    if (!isEndpointHolder(decl)) continue;
    const endpoints = new Map<string, KotlinEndpoint>();
    for (const fn of descendants(decl.node, 'function_declaration')) {
      if (owningDecl(facts, fn)?.fqcn !== decl.fqcn) continue; // a nested type's member
      const endpoint = endpointOf(fn, verbs);
      if (endpoint) endpoints.set(endpoint.name, endpoint);
    }
    if (endpoints.size > 0) out.set(decl.fqcn, { decl, endpoints, basePath: '' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Base path
// ---------------------------------------------------------------------------

interface BaseUrlSite {
  /** Literal contribution of its argument. */
  value: string;
  /** Name of the property/local whose initializer holds it, for the one-hop rule. */
  propertyName?: string;
  /** Koin qualifier of the enclosing `single(named("q")) { … }` binding, when any. */
  qualifier?: string;
  node: TsNode;
}

/** The `named("q")` qualifier of a call's value arguments. */
function qualifierOf(call: TsNode): string | undefined {
  for (const arg of callArgs(call)) {
    const value = namedChildren(arg).find((c) => c.type === 'call_expression');
    if (!value) continue;
    const chain = calleeChain(value);
    const name = chain?.members[chain.members.length - 1] ?? (chain?.root.text as string | undefined);
    if (name !== 'named') continue;
    const first = callArgs(value)[0];
    return stringValue(first ? argValue(first) : undefined);
  }
  return undefined;
}

function ancestorFacts(node: TsNode): { propertyName?: string; qualifier?: string } {
  let current: TsNode | undefined = node.parent;
  let propertyName: string | undefined;
  let qualifier: string | undefined;
  for (let hop = 0; current && hop < MAX_ANCESTOR_HOPS; hop++) {
    if (current.type === 'property_declaration' && !propertyName) {
      const decl = firstChildOfType(current, 'variable_declaration');
      propertyName = firstChildOfType(decl, 'simple_identifier')?.text as string | undefined;
    }
    if (current.type === 'call_expression' && !qualifier) qualifier = qualifierOf(current);
    current = current.parent;
  }
  return { propertyName, qualifier };
}

/** The `baseUrl` call a node sits inside, within a bounded ancestor walk. */
function enclosingBaseUrlCall(node: TsNode): TsNode | undefined {
  let current: TsNode | undefined = node.parent;
  for (let hop = 0; current && hop < MAX_CHAIN_HOPS; hop++) {
    if (current.type === 'call_expression') {
      const chain = calleeChain(current);
      if (chain && chain.members[chain.members.length - 1] === 'baseUrl') return current;
    }
    current = current.parent;
  }
  return undefined;
}

/**
 * Every `baseUrl(<expr>)` site in a file. A builder chain sitting in a PROPERTY INITIALIZER has
 * no enclosing function, so it never reaches `facts.calls` — those sites are recovered through
 * the string literals, which are collected unconditionally.
 */
function collectBaseUrlSites(facts: KotlinFileFacts): BaseUrlSite[] {
  const byOffset = new Map<number, TsNode>();
  for (const call of facts.calls) {
    if (call.name === 'baseUrl') byOffset.set(call.node.startIndex, call.node);
  }
  for (const literal of facts.strings) {
    const call = enclosingBaseUrlCall(literal.node);
    if (call) byOffset.set(call.startIndex, call);
  }
  const out: BaseUrlSite[] = [];
  for (const node of byOffset.values()) {
    const [arg] = callArgs(node);
    out.push({ value: literalSegments(arg ? argValue(arg) : undefined), node, ...ancestorFacts(node) });
  }
  return out;
}

/** The sole site matching a predicate, or undefined when none or more than one does. */
function soleSite(sites: readonly BaseUrlSite[], match: (s: BaseUrlSite) => boolean): BaseUrlSite | undefined {
  const hits = sites.filter(match);
  return hits.length === 1 ? hits[0] : undefined;
}

/**
 * The base path a single `create(<Iface>::class.java)` site yields, or undefined when none.
 *
 * `local` is the sites of the create site's OWN file; node offsets and bare property names are
 * both file-scoped facts, so matching either against the whole repository is what made a second
 * module's `private val retrofit = …baseUrl("/b/")` resolve to the first module's prefix. Only
 * the Koin qualifier — a written string, not a coincidence of spelling — is looked up repo-wide,
 * because a `single(named("q"))` binding legitimately lives in another file; even there a
 * contested qualifier abstains.
 */
function basePathForCreateSite(
  createNode: TsNode,
  local: readonly BaseUrlSite[],
  all: readonly BaseUrlSite[],
): string | undefined {
  const chain = calleeChain(createNode);
  const root = chain?.root;
  // (1) `Retrofit.Builder()….baseUrl(x)….create(…)` — the same expression.
  const inExpression = local.find(
    (s) => s.node.startIndex >= createNode.startIndex && s.node.endIndex <= createNode.endIndex,
  );
  if (inExpression) return inExpression.value;
  if (!root) return undefined;
  // (2) one hop through the property or local the receiver names, in this file.
  if (root.type === 'simple_identifier') {
    return soleSite(local, (s) => s.propertyName === (root.text as string))?.value;
  }
  // (3) one hop through a Koin qualifier: `get<Retrofit>(named("q"))` → the `single(named("q"))` binding.
  if (root.type === 'call_expression') {
    const qualifier = qualifierOf(root);
    if (!qualifier) return undefined;
    return soleSite(all, (s) => s.qualifier === qualifier)?.value;
  }
  return undefined;
}

function resolveBasePaths(
  allFacts: readonly KotlinFileFacts[],
  index: KotlinTypeIndex,
  apis: Map<string, ApiInterface>,
): void {
  const sitesByFile = new Map<string, BaseUrlSite[]>();
  const sites: BaseUrlSite[] = [];
  for (const facts of allFacts) {
    const own = collectBaseUrlSites(facts);
    sitesByFile.set(facts.relPath, own);
    sites.push(...own);
  }

  const candidates = new Map<string, Set<string>>();
  for (const facts of allFacts) {
    const local = sitesByFile.get(facts.relPath) ?? [];
    for (const site of facts.createSites) {
      if (!site.targetType) continue;
      const hit = index.resolve(site.targetType, facts);
      if (hit.status !== 'resolved' || !apis.has(hit.decl.fqcn)) continue;
      const base = basePathForCreateSite(site.node, local, sites);
      if (base === undefined) continue;
      const set = candidates.get(hit.decl.fqcn) ?? new Set<string>();
      set.add(base);
      candidates.set(hit.decl.fqcn, set);
    }
  }
  for (const [fqcn, values] of candidates) {
    const api = apis.get(fqcn);
    if (!api) continue;
    // Disagreement is not a majority vote: an empty base is the honest answer.
    api.basePath = values.size === 1 ? [...values][0] : '';
  }
}

// ---------------------------------------------------------------------------
// Call sites
// ---------------------------------------------------------------------------

/** The declared type of a single-name receiver: a local of the enclosing function, or a property. */
function receiverTypeName(
  facts: KotlinFileFacts,
  lookup: KotlinFileLookup,
  index: KotlinTypeIndex,
  call: KotlinFileFacts['calls'][number],
  name: string,
): string | undefined {
  const local = lookup.localsByFunction.get(call.enclosingFunctionId)?.get(name);
  if (local?.typeName) return local.typeName;
  if (!call.enclosingClassFqcn) return undefined;
  const owner = facts.declarations.get(call.enclosingClassFqcn);
  if (!owner) return undefined;
  for (const decl of index.supertypeChain(owner)) {
    const hit = decl.propertyTypes.get(name) ?? decl.diProperties.get(name)?.typeName;
    if (hit) return hit;
  }
  return undefined;
}

/** The declared type of a property `name` on `decl` or any resolved supertype of it. */
function propertyTypeOn(index: KotlinTypeIndex, decl: KotlinTypeDecl, name: string): string | undefined {
  for (const owner of index.supertypeChain(decl)) {
    const hit = owner.propertyTypes.get(name) || owner.diProperties.get(name)?.typeName;
    if (hit) return hit;
  }
  return undefined;
}

/**
 * The declaration a call's RECEIVER chain names, or undefined when any link is unresolved.
 *
 * `x.get(…)` is the one-hop shape: the receiver is a local, a parameter-less property or a
 * DI-delegated property whose declared type is the endpoint interface. An OBJECT FACADE adds one
 * more hop — `Facade.api.get(…)`, where `Facade` is an emitted `object` and `api` a property of
 * it typed by the interface. The walk is bounded at ONE intermediate member on purpose: deeper
 * chains are not resolvable from declared types alone and would be guesses.
 */
function receiverDecl(
  facts: KotlinFileFacts,
  lookup: KotlinFileLookup,
  factsByPath: ReadonlyMap<string, KotlinFileFacts>,
  index: KotlinTypeIndex,
  call: KotlinFileFacts['calls'][number],
): KotlinTypeDecl | undefined {
  const chain = calleeChain(call.node);
  if (!chain || chain.members.length === 0) return undefined;
  if (chain.root.type !== 'simple_identifier') return undefined;
  const rootName = chain.root.text as string;
  // The final member is the endpoint method; everything before it is a property hop.
  const hops = chain.members.slice(0, -1);
  if (hops.length > 1) return undefined;

  // The root is a binding whose declared type names a type, or a type (an `object`) itself.
  const rootType = receiverTypeName(facts, lookup, index, call, rootName);
  const rootHit = index.resolve(rootType ?? rootName, facts);
  if (rootHit.status !== 'resolved') return undefined;

  let decl = rootHit.decl;
  for (const hop of hops) {
    const propertyType = propertyTypeOn(index, decl, hop);
    if (!propertyType) return undefined;
    // The property's type name is written in the file that declares its owner.
    const scope = factsByPath.get(decl.filePath);
    if (!scope) return undefined;
    const hit = index.resolve(propertyType, scope);
    if (hit.status !== 'resolved') return undefined;
    decl = hit.decl;
  }
  return decl;
}

export function extractKotlinEgress(
  allFacts: readonly KotlinFileFacts[],
  index: KotlinTypeIndex,
  idGen: StableIdGenerator,
  cfg: { verbAnnotations?: string[] } = {},
): KotlinEgressResult {
  const verbs = cfg.verbAnnotations ?? DEFAULT_VERB_ANNOTATIONS;
  const apis = new Map<string, ApiInterface>();
  for (const facts of allFacts) {
    for (const [fqcn, api] of collectEndpoints(facts, verbs)) apis.set(fqcn, api);
  }
  const endpointsDefined = [...apis.values()].reduce((n, api) => n + api.endpoints.size, 0);
  if (apis.size > 0) resolveBasePaths(allFacts, index, apis);

  const factsByPath = new Map(allFacts.map((f) => [f.relPath, f]));
  const edges: ExternalCallEdge[] = [];
  for (const facts of allFacts) {
    const lookup = indexKotlinFile(facts);
    const ktorVerbs = importedKtorVerbs(facts);
    for (const call of facts.calls) {
      // `template` undefined = no static path (a dynamic endpoint).
      const emit = (client: string, method: HttpMethod, template: string | undefined) => {
        const line = call.location.startLine;
        const id = idGen.externalCallId(
          call.enclosingFunctionId,
          client,
          method,
          `${facts.relPath}:${line}:${template ?? ''}`,
        );
        edges.push({
          id,
          versionedId: idGen.versionedId(id, `${method} ${template ?? ''}`),
          callerId: call.enclosingFunctionId,
          // Empty on purpose — see the file header.
          serviceName: '',
          method,
          targetDescriptor:
            template === undefined
              ? { protocol: 'http' }
              : { protocol: 'http', http: { method, pathTemplate: template } },
          location: call.location,
        });
      };

      const ktorMethod = ktorVerbs.get(call.name);
      if (ktorMethod && call.receiverName) {
        const type = receiverTypeName(facts, lookup, index, call, call.receiverName);
        if (type?.replace(/\?$/, '').split('.').pop() === KTOR_CLIENT_TYPE) {
          // The enclosing function's parameters and locals shadow members: they are opaque here.
          const env = new Map<string, string>();
          for (const p of lookup.functionsById.get(call.enclosingFunctionId)?.parameters ?? []) {
            env.set(p.name, `{${p.name}}`);
          }
          for (const name of lookup.localsByFunction.get(call.enclosingFunctionId)?.keys() ?? []) {
            env.set(name, `{${name}}`);
          }
          const scope = { facts, root: fileRoot(call.node), owner: owningDecl(facts, call.node), env, hops: 0 };
          emit(KTOR_CLIENT_TYPE, ktorMethod, ktorPathTemplate({ index, factsByPath }, call.args, scope));
          continue;
        }
      }

      if (apis.size === 0) continue;
      const decl = receiverDecl(facts, lookup, factsByPath, index, call);
      if (!decl) continue;
      const api = apis.get(decl.fqcn);
      const endpoint = api?.endpoints.get(call.name);
      if (!api || !endpoint) continue;
      emit(
        api.decl.simpleName,
        endpoint.method,
        endpoint.dynamic ? undefined : joinPathTemplate(api.basePath, endpoint.path ?? ''),
      );
    }
  }
  return { edges, endpointsDefined, egressCallSites: edges.length };
}

// ---------------------------------------------------------------------------
// Ktor client
// ---------------------------------------------------------------------------

/**
 * Ktor has no endpoint definitions: a request is a verb builder from `io.ktor.client.request`
 * called on an `HttpClient` (`client.get(url) { … }`). The verbs are extension functions, so a
 * file can only call one it IMPORTS — that import, plus the receiver's declared type, is what
 * separates a request from any other `.get(…)`.
 */
const KTOR_CLIENT_TYPE = 'HttpClient';
const KTOR_REQUEST_PACKAGE = 'io.ktor.client.request';
/** Parameter names of the verb builders that carry the URL or its path. */
const KTOR_URL_ARGUMENTS: ReadonlySet<string> = new Set(['urlString', 'url', 'path']);
const KTOR_VERBS: ReadonlyMap<string, HttpMethod> = new Map([
  ['get', 'GET'],
  ['post', 'POST'],
  ['put', 'PUT'],
  ['patch', 'PATCH'],
  ['delete', 'DELETE'],
  ['head', 'HEAD'],
  ['options', 'OPTIONS'],
]);

/** The Ktor verb builders this file can call, by the local name they are imported under. */
function importedKtorVerbs(facts: KotlinFileFacts): ReadonlyMap<string, HttpMethod> {
  const out = new Map<string, HttpMethod>();
  for (const imp of facts.imports) {
    if (imp.isWildcard && imp.path === KTOR_REQUEST_PACKAGE) return KTOR_VERBS;
    if (!imp.path.startsWith(`${KTOR_REQUEST_PACKAGE}.`)) continue;
    const method = KTOR_VERBS.get(imp.path.slice(KTOR_REQUEST_PACKAGE.length + 1));
    if (method) out.set(imp.localName, method);
  }
  return out;
}

/**
 * The path of a URL argument, or undefined when nothing static remains. `scheme://host` and a
 * LEADING interpolation (the base URL variable) are dropped; later interpolations stay as
 * `{expr}` segments. The expression is folded by `foldUrl`; what that cannot read is dynamic.
 */
function ktorPathTemplate(folder: UrlFolder, args: readonly TsNode[], scope: UrlScope): string | undefined {
  // The URL is the first positional argument or one named as the URL. The component overload
  // (`get(host = …, path = …)`) names its arguments, and only `path` of those is a path.
  const label = (a: TsNode) => {
    const kids = namedChildren(a);
    return kids.length > 1 && kids[0].type === 'simple_identifier' ? (kids[0].text as string) : undefined;
  };
  const arg =
    args.find((a) => KTOR_URL_ARGUMENTS.has(label(a) ?? '')) ?? (args[0] && !label(args[0]) ? args[0] : undefined);
  const value = arg ? (argValue(arg) ?? arg) : undefined;
  let raw = value ? foldUrl(folder, value, scope) : undefined;
  if (raw === undefined) return undefined;
  const scheme = raw.indexOf('://');
  if (scheme >= 0) {
    const slash = raw.indexOf('/', scheme + 3);
    raw = slash >= 0 ? raw.slice(slash) : '';
  } else {
    raw = raw.replace(/^\{[^}]*\}/, '');
  }
  if (raw.replace(/\{[^}]*\}|\//g, '') === '') return undefined;
  return joinPathTemplate('', raw);
}

// ---------------------------------------------------------------------------
// URL folding
// ---------------------------------------------------------------------------

/** Declarations followed while folding one URL: a helper calling a helper is a handful. */
const MAX_URL_HOPS = 4;

interface UrlFolder {
  index: KotlinTypeIndex;
  factsByPath: ReadonlyMap<string, KotlinFileFacts>;
}

/** Where an expression is written: what an unqualified name in it can refer to. */
interface UrlScope {
  facts: KotlinFileFacts;
  root: TsNode;
  /** The innermost type declaration around the expression. */
  owner?: KotlinTypeDecl;
  /** Parameter and local names → their folded value (`{name}` when unknown). They shadow members. */
  env: ReadonlyMap<string, string>;
  hops: number;
}

function fileRoot(node: TsNode): TsNode {
  let cur = node;
  for (let i = 0; i < MAX_DESCENDANT_DEPTH && cur.parent; i++) cur = cur.parent;
  return cur;
}

/** The single receiver-less function `name` declared directly in `container`. Overloads are not guessed. */
function functionIn(container: TsNode | undefined, name: string): TsNode | undefined {
  if (!container) return undefined;
  const hits = namedChildren(container).filter(
    (c) => c.type === 'function_declaration' && functionName(c) === name && !receiverTypeOf(c),
  );
  return hits.length === 1 ? hits[0] : undefined;
}

/** The initializer of the read-only property `name` declared directly in `container`. */
function valueIn(container: TsNode | undefined, name: string): TsNode | undefined {
  if (!container) return undefined;
  for (const child of namedChildren(container)) {
    if (child.type !== 'property_declaration') continue;
    const prop = propertyFacts(child);
    if (prop?.name === name) return prop.isReadonly ? prop.initializer : undefined;
  }
  return undefined;
}

/** The one expression a function returns: an expression body, or a block that is only `return <expr>`. */
function returnedExpression(fn: TsNode): TsNode | undefined {
  const body = firstChildOfType(fn, 'function_body');
  const kids = body ? namedChildren(body) : [];
  if (kids.length !== 1) return undefined;
  if (kids[0].type !== 'statements') return kids[0];
  const statements = namedChildren(kids[0]);
  if (statements.length !== 1 || statements[0].type !== 'jump_expression') return undefined;
  return (statements[0].text as string).startsWith('return') ? namedChildren(statements[0])[0] : undefined;
}

function scopeOfDecl(folder: UrlFolder, decl: KotlinTypeDecl, hops: number): UrlScope | undefined {
  const facts = folder.factsByPath.get(decl.filePath);
  return facts ? { facts, root: fileRoot(decl.node), owner: decl, env: new Map(), hops } : undefined;
}

/** Where an unqualified name is looked up, nearest first: the owner, its companion, the file. */
function unqualified(scope: UrlScope, find: (container: TsNode | undefined) => TsNode | undefined): TsNode | undefined {
  const body = scope.owner && bodyOf(scope.owner.node);
  const companion = body && firstChildOfType(body, 'companion_object');
  return find(body) ?? find(companion && bodyOf(companion)) ?? find(scope.root);
}

/** An unqualified name: a parameter or local, else a read-only property in reach (`unqualified`). */
function foldName(folder: UrlFolder, name: string, scope: UrlScope): string {
  const bound = scope.env.get(name);
  if (bound !== undefined) return bound;
  const init = unqualified(scope, (container) => valueIn(container, name));
  if (!init || scope.hops >= MAX_URL_HOPS) return `{${name}}`;
  return foldUrl(folder, init, { ...scope, env: new Map(), hops: scope.hops + 1 }) ?? `{${name}}`;
}

/**
 * Folds a string-valued expression into a template: literals, `+` chains, `$x` / `${…}`
 * interpolation, read-only properties, and calls to an in-repo function whose body is ONE
 * expression, with its parameters substituted. A value that cannot be read becomes a `{name}`
 * placeholder; a CALL that cannot be followed makes the whole expression undefined, because an
 * unknown call may contribute any number of path segments.
 */
function foldUrl(folder: UrlFolder, node: TsNode, scope: UrlScope, depth = 0): string | undefined {
  if (depth > MAX_NESTED_DEPTH) return undefined;
  switch (node.type) {
    case 'parenthesized_expression': {
      const inner = namedChildren(node)[0];
      return inner ? foldUrl(folder, inner, scope, depth + 1) : undefined;
    }
    case 'string_literal': {
      let out = '';
      for (const part of namedChildren(node)) {
        if (part.type === 'string_content') out += part.text as string;
        else if (part.type === 'interpolated_identifier') out += foldName(folder, part.text as string, scope);
        else if (part.type === 'interpolated_expression') {
          const inner = namedChildren(part)[0];
          out += (inner && foldUrl(folder, inner, scope, depth + 1)) ?? `{${part.text}}`;
        }
      }
      return out;
    }
    case 'additive_expression': {
      if (node.child(1)?.text !== '+') return undefined;
      let out = '';
      for (const operand of namedChildren(node)) {
        const value = foldUrl(folder, operand, scope, depth + 1);
        if (value === undefined) return undefined;
        out += value;
      }
      return out;
    }
    case 'simple_identifier':
      return foldName(folder, node.text as string, scope);
    case 'navigation_expression': {
      // `Type.CONST`; any other member access is an opaque value.
      const [receiver, suffix] = namedChildren(node);
      const member = suffix && (firstChildOfType(suffix, 'simple_identifier')?.text as string | undefined);
      const opaque = `{${node.text}}`;
      if (receiver?.type !== 'simple_identifier' || !member || scope.env.has(receiver.text as string)) return opaque;
      const hit = folder.index.resolve(receiver.text as string, scope.facts);
      if (hit.status !== 'resolved' || scope.hops >= MAX_URL_HOPS) return opaque;
      const init = valueIn(bodyOf(hit.decl.node), member);
      const declScope = init && scopeOfDecl(folder, hit.decl, scope.hops + 1);
      return (declScope && foldUrl(folder, init, declScope, depth + 1)) ?? opaque;
    }
    case 'call_expression': {
      if (scope.hops >= MAX_URL_HOPS) return undefined;
      const chain = calleeChain(node);
      if (chain?.root.type !== 'simple_identifier' || chain.members.length > 1) return undefined;
      const rootName = chain.root.text as string;
      let fn: TsNode | undefined;
      let target: UrlScope | undefined;
      if (chain.members.length === 0) {
        fn = unqualified(scope, (container) => functionIn(container, rootName));
        target = { ...scope, hops: scope.hops + 1 };
      } else if (!scope.env.has(rootName)) {
        const hit = folder.index.resolve(rootName, scope.facts);
        if (hit.status !== 'resolved') return undefined;
        fn = functionIn(bodyOf(hit.decl.node), chain.members[0]);
        target = scopeOfDecl(folder, hit.decl, scope.hops + 1);
      }
      const expr = fn && returnedExpression(fn);
      if (!fn || !expr || !target) return undefined;

      // Every parameter is bound, so a name in the body never falls through to an outer member.
      const params = parameterFacts(fn).map((p) => p.name);
      const env = new Map(params.map((p) => [p, `{${p}}`]));
      callArgs(node).forEach((arg, i) => {
        const kids = namedChildren(arg);
        const label = kids.length > 1 && kids[0].type === 'simple_identifier' ? (kids[0].text as string) : undefined;
        const param = label ?? params[i];
        const value = argValue(arg);
        if (!param || !env.has(param) || !value) return;
        env.set(param, foldUrl(folder, value, scope, depth + 1) ?? `{${param}}`);
      });
      return foldUrl(folder, expr, { ...target, env }, depth + 1);
    }
    default:
      return undefined;
  }
}
