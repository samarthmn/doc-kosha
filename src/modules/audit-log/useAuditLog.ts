"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AuditLogFilters } from "@dockosha/extension-api";
import { createSupabaseBrowserClient } from "@/lib/supabase/browserClient";
import {
  fetchAuditLogActors,
  fetchAuditLogPage,
  type AuditLogActor,
  type AuditLogCursor,
  type AuditLogEntry,
  type AuditLogScreenScope,
} from "./auditLogQueries";

type AuditLogState = {
  entries: AuditLogEntry[];
  nextCursor: AuditLogCursor | null;
  /** First page in flight (initial load, refresh or a filter change). */
  isLoading: boolean;
  /** An older page in flight. */
  isLoadingMore: boolean;
  /** The first page failed. */
  error: string | null;
  /** An older page failed; the rows already shown stay. */
  loadMoreError: string | null;
};

const INITIAL_STATE: AuditLogState = {
  entries: [],
  nextCursor: null,
  isLoading: true,
  isLoadingMore: false,
  error: null,
  loadMoreError: null,
};

const FIRST_PAGE_ERROR = "Unable to load audit events right now.";
const MORE_ERROR = "Unable to load older entries right now.";

/**
 * Keyset-paged audit entries for one scope and one set of filters. Changing
 * the scope or the filters starts again from the newest page; a reply that
 * arrives after such a change is dropped.
 */
export const useAuditLog = (args: {
  workspaceId: string;
  scope: AuditLogScreenScope;
  filters: AuditLogFilters;
}) => {
  const { workspaceId, scope, filters } = args;
  const supabase = useMemo(() => createSupabaseBrowserClient(), []);
  const [state, setState] = useState<AuditLogState>(INITIAL_STATE);
  const generation = useRef(0);

  // Stable keys, so a new object with the same values does not reload.
  const scopeKey = JSON.stringify(scope);
  const filtersKey = JSON.stringify(filters);
  const query = useMemo(
    () => ({
      scope: JSON.parse(scopeKey) as AuditLogScreenScope,
      filters: JSON.parse(filtersKey) as AuditLogFilters,
    }),
    [filtersKey, scopeKey],
  );

  const loadFirstPage = useCallback(async () => {
    const current = ++generation.current;
    if (!workspaceId) {
      setState({ ...INITIAL_STATE, isLoading: false });
      return;
    }
    setState((prev) => ({
      ...prev,
      isLoading: true,
      isLoadingMore: false,
      error: null,
      loadMoreError: null,
    }));
    try {
      const page = await fetchAuditLogPage(supabase, {
        workspaceId,
        scope: query.scope,
        filters: query.filters,
        cursor: null,
      });
      if (current !== generation.current) return;
      setState({
        entries: page.entries,
        nextCursor: page.nextCursor,
        isLoading: false,
        isLoadingMore: false,
        error: null,
        loadMoreError: null,
      });
    } catch (error) {
      if (current !== generation.current) return;
      console.error("[audit-log] failed to load events", {
        workspaceId,
        scope: query.scope,
        error,
      });
      setState({
        ...INITIAL_STATE,
        isLoading: false,
        error: FIRST_PAGE_ERROR,
      });
    }
  }, [query, supabase, workspaceId]);

  const loadMore = useCallback(async () => {
    const cursor = state.nextCursor;
    if (!cursor || state.isLoading || state.isLoadingMore || !workspaceId) {
      return;
    }
    const current = generation.current;
    setState((prev) => ({ ...prev, isLoadingMore: true, loadMoreError: null }));
    try {
      const page = await fetchAuditLogPage(supabase, {
        workspaceId,
        scope: query.scope,
        filters: query.filters,
        cursor,
      });
      if (current !== generation.current) return;
      setState((prev) => {
        // Keyset pages never overlap; this only guards a double click.
        const seen = new Set(prev.entries.map((entry) => entry.id));
        return {
          ...prev,
          entries: [
            ...prev.entries,
            ...page.entries.filter((entry) => !seen.has(entry.id)),
          ],
          nextCursor: page.nextCursor,
          isLoadingMore: false,
          loadMoreError: null,
        };
      });
    } catch (error) {
      if (current !== generation.current) return;
      console.error("[audit-log] failed to load older events", {
        workspaceId,
        scope: query.scope,
        error,
      });
      setState((prev) => ({
        ...prev,
        isLoadingMore: false,
        loadMoreError: MORE_ERROR,
      }));
    }
  }, [
    query,
    state.isLoading,
    state.isLoadingMore,
    state.nextCursor,
    supabase,
    workspaceId,
  ]);

  useEffect(() => {
    void loadFirstPage();
  }, [loadFirstPage]);

  return {
    entries: state.entries,
    hasMore: state.nextCursor !== null,
    isLoading: state.isLoading,
    isLoadingMore: state.isLoadingMore,
    error: state.error,
    loadMoreError: state.loadMoreError,
    reload: loadFirstPage,
    loadMore,
  };
};

/** The actors for the actor filter of one scope. */
export const useAuditLogActors = (args: {
  workspaceId: string;
  scope: AuditLogScreenScope;
}) => {
  const { workspaceId } = args;
  const supabase = useMemo(() => createSupabaseBrowserClient(), []);
  const scopeKey = JSON.stringify(args.scope);
  const [actors, setActors] = useState<AuditLogActor[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);

  const reload = useCallback(async () => {
    const current = ++generation.current;
    if (!workspaceId) {
      setActors([]);
      setIsLoading(false);
      setError(null);
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      const next = await fetchAuditLogActors(supabase, {
        workspaceId,
        scope: JSON.parse(scopeKey) as AuditLogScreenScope,
      });
      if (current !== generation.current) return;
      setActors(next);
    } catch (err) {
      if (current !== generation.current) return;
      console.error("[audit-log] failed to load actors", {
        workspaceId,
        error: err,
      });
      setActors([]);
      setError("Unable to load actors.");
    } finally {
      if (current === generation.current) setIsLoading(false);
    }
  }, [scopeKey, supabase, workspaceId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { actors, isLoading, error, reload };
};
