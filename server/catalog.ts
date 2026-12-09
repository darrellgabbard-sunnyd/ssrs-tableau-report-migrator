import type { Request } from 'express';
import { createWorkspaceClient, type WorkspaceClient } from '@databricks/appkit';
import type { CatalogColumn, CatalogTable } from '../shared/model.js';

/**
 * Build a workspace client that acts as the signed-in user (OBO). The Apps
 * proxy forwards the user's token in `x-forwarded-access-token`. In local
 * development that header is absent, so we fall back to the app's own
 * credentials purely so the UI is testable; production requires the token.
 */
export function userWorkspaceClient(req: Request): WorkspaceClient {
  const token = req.header('x-forwarded-access-token');
  const host = process.env.DATABRICKS_HOST;
  if (token) {
    return createWorkspaceClient({ token, host });
  }
  if (process.env.NODE_ENV !== 'development') {
    throw Object.assign(new Error('No user token was forwarded with the request.'), {
      status: 401,
    });
  }
  return createWorkspaceClient({ host });
}

async function getJson<T>(
  client: WorkspaceClient,
  path: string,
  query?: Record<string, string>
): Promise<T> {
  const res = await client.request({ method: 'GET', path, query });
  return (await res.json()) as T;
}

export async function listCatalogs(client: WorkspaceClient): Promise<string[]> {
  const names: string[] = [];
  let pageToken: string | undefined;
  for (let i = 0; i < 20; i++) {
    const query: Record<string, string> = { max_results: '500' };
    if (pageToken) query.page_token = pageToken;
    const data = await getJson<{
      catalogs?: { name: string }[];
      next_page_token?: string;
    }>(client, '/api/2.1/unity-catalog/catalogs', query);
    for (const c of data.catalogs ?? []) names.push(c.name);
    pageToken = data.next_page_token;
    if (!pageToken) break;
  }
  return names.sort((a, b) => a.localeCompare(b));
}

export async function listSchemas(
  client: WorkspaceClient,
  catalog: string
): Promise<string[]> {
  const names: string[] = [];
  let pageToken: string | undefined;
  for (let i = 0; i < 20; i++) {
    const query: Record<string, string> = { catalog_name: catalog, max_results: '500' };
    if (pageToken) query.page_token = pageToken;
    const data = await getJson<{
      schemas?: { name: string }[];
      next_page_token?: string;
    }>(client, '/api/2.1/unity-catalog/schemas', query);
    for (const s of data.schemas ?? []) names.push(s.name);
    pageToken = data.next_page_token;
    if (!pageToken) break;
  }
  return names.sort((a, b) => a.localeCompare(b));
}

interface UcTable {
  name: string;
  columns?: { name: string; type_text?: string; type_name?: string }[];
}

export async function listTables(
  client: WorkspaceClient,
  catalog: string,
  schema: string
): Promise<CatalogTable[]> {
  const tables: CatalogTable[] = [];
  let pageToken: string | undefined;
  for (let i = 0; i < 20; i++) {
    const query: Record<string, string> = {
      catalog_name: catalog,
      schema_name: schema,
      max_results: '200',
    };
    if (pageToken) query.page_token = pageToken;
    const data = await getJson<{ tables?: UcTable[]; next_page_token?: string }>(
      client,
      '/api/2.1/unity-catalog/tables',
      query
    );
    for (const t of data.tables ?? []) {
      const columns: CatalogColumn[] = (t.columns ?? []).map((c) => ({
        name: c.name,
        type: (c.type_text ?? c.type_name ?? 'string').toLowerCase(),
      }));
      tables.push({
        catalog,
        schema,
        name: t.name,
        fullName: `${catalog}.${schema}.${t.name}`,
        columns,
      });
    }
    pageToken = data.next_page_token;
    if (!pageToken) break;
  }
  return tables.sort((a, b) => a.name.localeCompare(b.name));
}
