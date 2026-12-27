import { Delete, Get, Patch, Post, Put, SetMetadata, UseGuards } from '@nestjs/common';
import { ApiError } from '@/answers/api-error';
import { BeginGuard } from '@/endpoints/input.guard';
import type { AnyEndpoint } from '@/endpoints/endpoint';
import { ENDPOINT, UNAVAILABLE } from '@/endpoints/metadata';

export type Action = 'list' | 'create' | 'get' | 'update' | 'remove';

export type UnavailableReasons = Partial<Record<Action, string>> & {
  /** Where one of them is, when it is not `/:id`. */
  item?: string;
  /** Where the list is, when it is not `/`. */
  collection?: string;
};

const ROUTES: Record<Action, { item: boolean; methods: ((path: string) => MethodDecorator)[]; verbs: string[] }> = {
  list: { item: false, methods: [Get], verbs: ['GET'] },
  create: { item: false, methods: [Post], verbs: ['POST'] },
  get: { item: true, methods: [Get], verbs: ['GET'] },
  update: { item: true, methods: [Patch, Put], verbs: ['PATCH', 'PUT'] },
  remove: { item: true, methods: [Delete], verbs: ['DELETE'] },
};

export interface UnavailableAction {
  action: Action;
  path: string;
  verbs: string[];
  reason: string;
}

/**
 * The actions of the CRUD this resource does not have, each with its reason. They answer 405 with that reason and
 * the actions there are in `Allow`, instead of a 404 that says nothing, and the documentation lists them.
 */
export function UnavailableActions(reasons: UnavailableReasons): ClassDecorator {
  const { item = '/:id', collection = '/', ...actions } = reasons;
  return (target) => {
    const prototype = target.prototype as object;
    const listed: UnavailableAction[] = [];
    for (const [action, reason] of Object.entries(actions) as [Action, string][]) {
      const route = ROUTES[action];
      const path = route.item ? item : collection;
      listed.push({ action, path, verbs: route.verbs, reason });
      const allow = allowedAt(prototype, path);
      route.methods.forEach((method, index) => refuse(prototype, `${action}Unavailable${index || ''}`, method(path), { action, reason, allow }));
    }
    SetMetadata(UNAVAILABLE, listed)(target);
  };
}

/** The methods the resource does take at a path, for the `Allow` header. */
function allowedAt(prototype: object, path: string): string {
  const shape = (value: string) => value.replace(/:\w+/g, ':');
  const endpoints = Object.values(Object.getOwnPropertyDescriptors(prototype)).flatMap(({ value }) => {
    const endpoint = typeof value === 'function' ? (Reflect.getMetadata(ENDPOINT, value as object) as AnyEndpoint | undefined) : undefined;
    return endpoint && shape(endpoint.path) === shape(path) ? [endpoint.method] : [];
  });
  return endpoints.sort().join(', ');
}

/** Adds a handler to the controller that only refuses. Added after the real ones, so it never hides any. */
function refuse(prototype: object, name: string, route: MethodDecorator, refusal: { action: Action; reason: string; allow: string }): void {
  const { action, reason, allow } = refusal;
  const handler = {
    [name](): never {
      throw new ApiError('action_unavailable', { message: reason, data: { action }, headers: { Allow: allow } });
    },
  }[name]!;
  const descriptor: PropertyDescriptor = { value: handler, writable: true, configurable: true, enumerable: false };
  Object.defineProperty(prototype, name, descriptor);
  route(prototype, name, descriptor);
  UseGuards(BeginGuard)(prototype, name, descriptor);
}

