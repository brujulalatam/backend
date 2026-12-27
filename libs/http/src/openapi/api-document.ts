import { Inject, Injectable } from '@nestjs/common';
import { DiscoveryService, MetadataScanner } from '@nestjs/core';
import { type AnyEndpoint, API_PREFIX, type Resource } from '@/endpoints/endpoint';
import { ENDPOINT, RESOURCE, UNAVAILABLE } from '@/endpoints/metadata';
import type { UnavailableAction } from '@/endpoints/unavailable';
import { buildDocument, type DocumentedResource, type OpenApiDocument } from '@/openapi/document';
import { API_OPTIONS, type ApiOptions } from '@/options';

/** The contract of the endpoints this process serves, written once from what their decorators say. */
@Injectable()
export class ApiDocument {
  private written?: OpenApiDocument;

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    @Inject(API_OPTIONS) private readonly options: ApiOptions,
  ) {}

  get document(): OpenApiDocument {
    this.written ??= buildDocument(this.resources(), this.options);
    return this.written;
  }

  resources(): DocumentedResource[] {
    const controllers = this.discovery.getControllers().map((wrapper) => wrapper.metatype);
    return controllers.flatMap((controller) => {
      const resource = controller && (Reflect.getMetadata(RESOURCE, controller) as Resource | undefined);
      return resource ? [this.describe(controller, resource)] : [];
    });
  }

  private describe(controller: object, resource: Resource): DocumentedResource {
    const prototype = (controller as { prototype: Record<string, object> }).prototype;
    const endpoints = this.scanner.getAllMethodNames(prototype).flatMap((name) => {
      const endpoint = Reflect.getMetadata(ENDPOINT, prototype[name]!) as AnyEndpoint | undefined;
      return endpoint ? [{ name, endpoint }] : [];
    });
    return {
      resource,
      base: `/${resource.root ?? `${API_PREFIX}/${resource.path}`}`,
      endpoints,
      unavailable: (Reflect.getMetadata(UNAVAILABLE, controller) as UnavailableAction[] | undefined) ?? [],
    };
  }
}
