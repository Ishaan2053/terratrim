import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { type CanActivate, type ExecutionContext, Inject, Injectable, MisdirectedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AppConfig } from '../../configuration/config.js';
import { CONFIG } from '../../configuration/configuration.module.js';
import { isPublic } from './public.decorator.js';

/**
 * Stops DNS rebinding: a web site can point its own name at 127.0.0.1 and then read our answers in the visitor's browser,
 * but the browser still sends that name as the host. An IP address cannot be rebound, so those are always fine.
 */
@Injectable()
export class HostGuard implements CanActivate {
  private readonly allowed: ReadonlySet<string>;

  constructor(
    @Inject(CONFIG) { host, allowedHosts }: AppConfig,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {
    this.allowed = new Set(['localhost', host.toLowerCase(), ...allowedHosts]);
  }

  canActivate(context: ExecutionContext): boolean {
    if (isPublic(this.reflector, context)) return true;
    const name = hostName(context.switchToHttp().getRequest<IncomingMessage>().headers.host);
    if (name && (isIP(name) !== 0 || this.allowed.has(name))) return true;
    throw new MisdirectedException('This host name is not in allowedHosts');
  }
}

/** Without the port, and without the brackets of an IPv6 address. */
function hostName(header: string | undefined): string | undefined {
  const url = header ? URL.parse(`http://${header}`) : undefined;
  return url?.hostname.replace(/^\[|\]$/g, '');
}
