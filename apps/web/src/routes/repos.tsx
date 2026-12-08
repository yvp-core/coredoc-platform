import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { meQueryOptions } from '@/api/queries/me';
import { connectRepo, disconnectRepo, repoStateQueryOptions, reposQueryOptions } from '@/api/queries/repos';
import type { WorkspaceRepo } from '@/api/types';
import { EmptyNote } from '@/components/empty-note';
import { PageHead } from '@/components/page-head';
import { QueryBoundary } from '@/components/query-boundary';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHead } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, Td, Th, Tr } from '@/features/teams/table';
import { hasAdminAccess } from '@/lib/roles';
import { formatRelativeTime } from '@/lib/time';
import { findWorkspace } from './workspace';

const NUM = new Intl.NumberFormat('en-US');
const fmt = (n: number | null | undefined) => (n === null || n === undefined ? '—' : NUM.format(Math.round(n)));

/** The CLI path that publishes a repo's code graph — see `coredoc push` in packages/cli/src/index.ts. */
const PUSH_HINT = 'coredoc push <repo> --remote --workspace-id <id>';

/** `git@github.com:acme/orders-api.git` → `orders-api`: what the CLI names a repo by default. */
const nameFromGitUrl = (url: string) =>
  url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split(/[/:]/)
    .pop() ?? '';

function RepoRow({
  repo,
  wsId,
  canManage,
  onRemove,
}: {
  repo: WorkspaceRepo;
  wsId: string;
  canManage: boolean;
  onRemove: () => void;
}) {
  // Summary version is the one field the control-plane list row does not
  // carry — it describes the graph actually being served, so it comes from
  // the per-repo /state endpoint. A dash until it lands; never a stand-in.
  const state = useQuery(repoStateQueryOptions(wsId, repo.repoName));

  return (
    <Tr>
      <Td>
        <div className="font-medium text-ink-1">{repo.repoName}</div>
        <div className="truncate font-mono text-[12px] text-ink-4">{repo.gitUrl ?? repo.repoKey}</div>
      </Td>
      <Td>{fmt(repo.nodeCount)}</Td>
      <Td>{fmt(repo.edgeCount)}</Td>
      <Td className="text-ink-4">{repo.lastPushedAt ? formatRelativeTime(repo.lastPushedAt) : 'not parsed yet'}</Td>
      <Td className="font-mono text-[12px]">{state.data?.currentSummaryVersion ?? '—'}</Td>
      {canManage ? (
        <Td className="pr-0">
          <Button variant="ghost" size="sm" onClick={onRemove}>
            Remove
          </Button>
        </Td>
      ) : null}
    </Tr>
  );
}

function RemoveRepoDialog({ wsId, repo, onClose }: { wsId: string; repo: WorkspaceRepo | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState('');
  const remove = useMutation({
    mutationFn: (repoId: string) => disconnectRepo(wsId, repoId),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'repos'] }),
        queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'config'] }),
      ]);
      onClose();
    },
  });

  return (
    <Dialog
      open={repo !== null}
      onOpenChange={(open) => {
        if (!open) {
          setConfirm('');
          remove.reset();
          onClose();
        }
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Remove repository</DialogTitle>
          <DialogDescription>
            This disconnects <span className="font-mono">{repo?.repoName}</span> from the workspace. Its graph stops
            being served to members and MCP clients. Push it again to restore it.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-2">
          <label htmlFor="confirm-repo" className="text-[12.5px] text-ink-3">
            Type <span className="font-mono text-ink-1">{repo?.repoName}</span> to confirm
          </label>
          <Input
            id="confirm-repo"
            value={confirm}
            autoComplete="off"
            onChange={(event) => setConfirm(event.target.value)}
          />
          {remove.isError ? (
            <div className="text-[12.5px] text-danger-text">
              {remove.error instanceof Error ? remove.error.message : 'Removal failed'}
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setConfirm('');
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={repo === null || confirm !== repo.repoName || remove.isPending}
            onClick={() => repo && remove.mutate(repo.id)}
          >
            {remove.isPending ? 'Removing…' : 'Remove'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ConnectRepoDialog({ wsId, open, onClose }: { wsId: string; open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [gitUrl, setGitUrl] = useState('');
  // null = still following the name the URL suggests.
  const [typedName, setTypedName] = useState<string | null>(null);
  const repoName = (typedName ?? nameFromGitUrl(gitUrl)).trim();
  const [key, setKey] = useState('');

  const connect = useMutation({
    mutationFn: connectRepo,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'repos'] });
      close();
    },
  });

  function close() {
    setGitUrl('');
    setTypedName(null);
    setKey('');
    connect.reset();
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Connect repository</DialogTitle>
          <DialogDescription>
            Agent runs and intent can use the repository as soon as it is connected. Its code graph arrives with the
            first <span className="font-mono">coredoc push</span>.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            connect.mutate({
              wsId,
              repoName,
              gitUrl: gitUrl.trim(),
              ...(key.trim() ? { intentRepoKey: key.trim() } : {}),
            });
          }}
        >
          <DialogBody className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="connect-repo-url">Git URL</Label>
              <Input
                id="connect-repo-url"
                value={gitUrl}
                autoComplete="off"
                placeholder="https://github.com/acme/orders-api.git"
                onChange={(event) => setGitUrl(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="connect-repo-name">Name</Label>
              <Input
                id="connect-repo-name"
                value={typedName ?? nameFromGitUrl(gitUrl)}
                autoComplete="off"
                onChange={(event) => setTypedName(event.target.value)}
              />
              <p className="text-[12.5px] text-ink-4">
                Use the name this repository has in the CLI or CI config, so a later push attaches its graph here.
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="connect-repo-key">Key (optional)</Label>
              <Input
                id="connect-repo-key"
                value={key}
                autoComplete="off"
                placeholder={repoName}
                onChange={(event) => setKey(event.target.value)}
              />
              <p className="text-[12.5px] text-ink-4">
                Only when that config gives the repository a separate key (
                <span className="font-mono">repos[].key</span>, <span className="font-mono">intent-repo-key</span>). It
                cannot be changed later.
              </p>
            </div>
            {connect.isError ? (
              <div className="text-[12.5px] text-danger-text">
                {connect.error instanceof Error ? connect.error.message : 'Connecting failed'}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!repoName || !gitUrl.trim() || connect.isPending}>
              {connect.isPending ? 'Connecting…' : 'Connect'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ReposContent({ wsId, canManage }: { wsId: string; canManage: boolean }) {
  const reposQuery = useQuery(reposQueryOptions(wsId));
  const [pending, setPending] = useState<WorkspaceRepo | null>(null);
  const [connecting, setConnecting] = useState(false);

  return (
    <>
      <QueryBoundary query={reposQuery}>
        {(repos) => (
          <Card>
            <CardHead
              title="Connected repositories"
              sub={`${repos.length} in this workspace`}
              right={
                canManage ? (
                  <Button size="sm" onClick={() => setConnecting(true)}>
                    Connect repository
                  </Button>
                ) : null
              }
            />
            <CardBody className="overflow-x-auto pt-2">
              {repos.length === 0 ? (
                <EmptyNote>
                  {canManage ? 'Connect a repository' : 'A workspace admin can connect a repository'} by its name and
                  git URL. To add its code graph, parse it and push from the CLI:{' '}
                  <span className="font-mono text-ink-2">{PUSH_HINT}</span>
                </EmptyNote>
              ) : (
                <Table minWidth={680}>
                  <thead>
                    <tr>
                      <Th>Repository</Th>
                      <Th>Nodes</Th>
                      <Th>Edges</Th>
                      <Th>Last push</Th>
                      <Th>Summary</Th>
                      {canManage ? <Th className="pr-0">&nbsp;</Th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {repos.map((repo) => (
                      <RepoRow
                        key={repo.id}
                        repo={repo}
                        wsId={wsId}
                        canManage={canManage}
                        onRemove={() => setPending(repo)}
                      />
                    ))}
                  </tbody>
                </Table>
              )}
            </CardBody>
          </Card>
        )}
      </QueryBoundary>
      <RemoveRepoDialog wsId={wsId} repo={pending} onClose={() => setPending(null)} />
      <ConnectRepoDialog wsId={wsId} open={connecting} onClose={() => setConnecting(false)} />
    </>
  );
}

export function WorkspaceRepos() {
  const { slug } = useParams({ strict: false });
  const { data: me } = useSuspenseQuery(meQueryOptions);
  const workspace = slug ? findWorkspace(me, slug) : undefined;

  // Unreachable: /w/$slug's beforeLoad redirects an unknown slug before this renders.
  if (!workspace) return null;

  return (
    <>
      <PageHead
        title="Repositories"
        sub="Repositories connected to this workspace, and the code graphs pushed for them."
      />
      <ReposContent wsId={workspace.id} canManage={hasAdminAccess(workspace.role)} />
    </>
  );
}
