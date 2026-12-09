import { useCallback, useEffect, useState } from 'react';
import { fetchCatalogs, fetchSchemas, fetchTables } from '@/lib/api';
import type { CatalogTable } from '@shared/model';

export function useCatalog() {
  const [catalogs, setCatalogs] = useState<string[]>([]);
  const [catalogErr, setCatalogErr] = useState<string | null>(null);
  const [loadingCatalogs, setLoadingCatalogs] = useState(true);
  const [schemasByCatalog, setSchemasByCatalog] = useState<Record<string, string[]>>({});
  const [tablesByKey, setTablesByKey] = useState<Record<string, CatalogTable[]>>({});
  const [loadingKey, setLoadingKey] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingCatalogs(true);
    fetchCatalogs()
      .then((c) => active && setCatalogs(c))
      .catch((e: unknown) =>
        active ? setCatalogErr(e instanceof Error ? e.message : 'Could not load catalogs.') : null
      )
      .finally(() => active && setLoadingCatalogs(false));
    return () => {
      active = false;
    };
  }, []);

  const loadSchemas = useCallback(
    async (catalog: string) => {
      if (schemasByCatalog[catalog]) return;
      try {
        const s = await fetchSchemas(catalog);
        setSchemasByCatalog((p) => ({ ...p, [catalog]: s }));
      } catch {
        setSchemasByCatalog((p) => ({ ...p, [catalog]: [] }));
      }
    },
    [schemasByCatalog]
  );

  const loadTables = useCallback(
    async (catalog: string, schema: string) => {
      const key = `${catalog}.${schema}`;
      if (tablesByKey[key]) return tablesByKey[key];
      setLoadingKey(key);
      try {
        const t = await fetchTables(catalog, schema);
        setTablesByKey((p) => ({ ...p, [key]: t }));
        return t;
      } catch {
        setTablesByKey((p) => ({ ...p, [key]: [] }));
        return [];
      } finally {
        setLoadingKey(null);
      }
    },
    [tablesByKey]
  );

  return {
    catalogs,
    catalogErr,
    loadingCatalogs,
    schemasByCatalog,
    tablesByKey,
    loadingKey,
    loadSchemas,
    loadTables,
  };
}
