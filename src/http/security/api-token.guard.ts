import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type CanActivate, type ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { isPublic } from './public.decorator.js';

export const API_TOKEN = Symbol('ApiToken');

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

/** Only registered when there is a token. */
@Injectable()
export class ApiTokenGuard implements CanActivate {
  private readonly expected: Buffer;

  constructor(
    @Inject(API_TOKEN) token: string,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {
    this.expected = digest(token);
  }

  canActivate(context: ExecutionContext): boolean {
    if (isPublic(this.reflector, context)) return true;
    const http = context.switchToHttp();
    const { headers, method } = http.getRequest<IncomingMessage>();
    const given = tokenIn(headers.authorization ?? '', method === 'GET' || method === 'HEAD');
    // Digests have one length, which timingSafeEqual needs, and so do not give away the length of the token either.
    if (given !== null && timingSafeEqual(digest(given), this.expected)) return true;
    http.getResponse<ServerResponse>().setHeader('WWW-Authenticate', ['Bearer', 'Basic realm="Terratrim"']);
    throw new UnauthorizedException('A valid API token is required');
  }
}

/**
 * A browser cannot send a bearer token for the status page, but it can ask for a password: the token, with any user name.
 * Browsers then attach it to requests that other sites cause too, so it only counts for reading.
 */
function tokenIn(authorization: string, reading: boolean): string | null {
  const [, scheme = '', value = ''] = /^(\S+) +(\S+)$/.exec(authorization) ?? [];
  if (scheme.toLowerCase() === 'bearer') return value;
  if (scheme.toLowerCase() !== 'basic' || !reading) return null;
  const pair = Buffer.from(value, 'base64').toString();
  return pair.includes(':') ? pair.slice(pair.indexOf(':') + 1) : null;
}
