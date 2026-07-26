import { Controller, Get } from '@nestjs/common';
import { buildOpenApiDocument } from './openapi-document';

@Controller()
export class DocsController {
  /** Serves the OpenAPI document (REST routes + the websocket gateway, under `x-websocket-gateway`). */
  @Get('docs')
  getOpenApiDocument(): Record<string, unknown> {
    return buildOpenApiDocument();
  }
}
