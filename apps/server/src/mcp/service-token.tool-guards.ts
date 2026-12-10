import { CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';

import { TokenPermission } from '../auth/token-permissions.js';
import { type AuthenticatedMcpRequest, McpAuthKind } from './mcp-auth-context.js';

/**
 * Keep a tool out of the listing of a service token that can never call it, so
 * a read-only agent does not carry descriptions of tools it will be refused.
 * The gates inside the tools stay the authority; like IntentEnabledToolGuard,
 * these return false and never throw.
 */

function mcpRequest(context: ExecutionContext): AuthenticatedMcpRequest {
  return context.switchToHttp().getRequest<AuthenticatedMcpRequest>();
}

/** For tools whose every action takes the reviewer gate: a user session only. */
@Injectable()
export class UserSessionToolGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    return mcpRequest(context)?.mcpAuthKind === McpAuthKind.Jwt;
  }
}

/** For intent_propose: a user session, or a service token carrying `intent:propose`. */
@Injectable()
export class IntentProposeToolGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = mcpRequest(context);
    if (request?.mcpAuthKind === McpAuthKind.Jwt) return true;
    return (
      request?.mcpAuthKind === McpAuthKind.ServiceToken &&
      Boolean(request.serviceTokenPermissions?.includes(TokenPermission.IntentPropose))
    );
  }
}
