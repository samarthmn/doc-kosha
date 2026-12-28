"use client";

import { useCallback, useSyncExternalStore } from "react";
import { z } from "zod";

import {
  PAID_FEATURE_KEYS,
  type PaidFeature,
} from "@/modules/billing/features";

// Which paid features are installed in this build and switched on, as the
// server reports it in GET /api/billing/features. Any failure answers "none".
// - `installed`: on for this workspace. Screens use it to show the add-on's
//   controls.
// - `allowed`: on for this workspace and in its plan.
// - `listed`: on for every workspace. Plan lists use it, so they never
//   advertise a feature the build cannot serve, the server has turned off, or
//   only some workspaces have.
//
// All uses on a page share one request. A page that is opened later asks
// again, and shows the answer before until the new one is there.

const ResponseSchema = z.object({
  features: z.record(
    z.string(),
    z.object({
      entitled: z.boolean().default(false),
      installed: z.boolean(),
      enabled: z.boolean(),
      openToEveryone: z.boolean().default(false),
    }),
  ),
});

type PaidFeatureLists = {
  installed: readonly PaidFeature[];
  allowed: readonly PaidFeature[];
  listed: readonly PaidFeature[];
};

type UseInstalledPaidFeaturesResult = PaidFeatureLists & {
  isLoading: boolean;
};

const NONE: readonly PaidFeature[] = [];
const NO_LISTS: PaidFeatureLists = {
  installed: NONE,
  allowed: NONE,
  listed: NONE,
};
const NO_FEATURES: UseInstalledPaidFeaturesResult = {
  ...NO_LISTS,
  isLoading: false,
};
const LOADING: UseInstalledPaidFeaturesResult = {
  ...NO_LISTS,
  isLoading: true,
};

/** Within this time a new use takes the answer that is there. */
const FRESH_MS = 10_000;

type SharedAnswer = {
  value: UseInstalledPaidFeaturesResult;
  /** Null before the first answer. */
  answeredAt: number | null;
  isAsking: boolean;
  listeners: Set<() => void>;
};

/** By workspace, for the time the browser tab is open. */
const answers = new Map<string, SharedAnswer>();

const readAnswer = (body: unknown): UseInstalledPaidFeaturesResult => {
  const parsed = ResponseSchema.safeParse(body);
  if (!parsed.success) return NO_FEATURES;
  const { features } = parsed.data;
  const installed = PAID_FEATURE_KEYS.filter(
    (feature) =>
      features[feature]?.installed === true &&
      features[feature]?.enabled === true,
  );
  return {
    installed,
    allowed: installed.filter(
      (feature) => features[feature]?.entitled === true,
    ),
    listed: installed.filter(
      (feature) => features[feature]?.openToEveryone === true,
    ),
    isLoading: false,
  };
};

const ask = async (
  workspaceId: string,
): Promise<UseInstalledPaidFeaturesResult> => {
  const params = new URLSearchParams({ workspaceId });
  const res = await fetch(`/api/billing/features?${params.toString()}`, {
    method: "GET",
    cache: "no-store",
  });
  return res.ok ? readAnswer(await res.json()) : NO_FEATURES;
};

const isSame = (
  left: UseInstalledPaidFeaturesResult,
  right: UseInstalledPaidFeaturesResult,
): boolean => JSON.stringify(left) === JSON.stringify(right);

const refresh = async (
  workspaceId: string,
  answer: SharedAnswer,
): Promise<void> => {
  answer.isAsking = true;
  let value: UseInstalledPaidFeaturesResult;
  try {
    value = await ask(workspaceId);
  } catch (err) {
    console.warn("[billing] failed to load installed paid features", err);
    // Without a connection the answer before still counts.
    value = answer.answeredAt === null ? NO_FEATURES : answer.value;
  }
  answer.isAsking = false;
  answer.answeredAt = Date.now();
  if (isSame(answer.value, value)) return;
  answer.value = value;
  for (const listener of [...answer.listeners]) listener();
};

const subscribe = (workspaceId: string, listener: () => void) => {
  const answer: SharedAnswer = answers.get(workspaceId) ?? {
    value: LOADING,
    answeredAt: null,
    isAsking: false,
    listeners: new Set(),
  };
  answers.set(workspaceId, answer);
  answer.listeners.add(listener);
  const isFresh =
    answer.answeredAt !== null && Date.now() - answer.answeredAt < FRESH_MS;
  if (!answer.isAsking && !isFresh) void refresh(workspaceId, answer);
  return () => {
    answer.listeners.delete(listener);
  };
};

const doNothing = (): void => undefined;

export const useInstalledPaidFeatures = (
  workspaceId: string | null | undefined,
): UseInstalledPaidFeaturesResult =>
  useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        workspaceId ? subscribe(workspaceId, listener) : doNothing,
      [workspaceId],
    ),
    () =>
      workspaceId ? (answers.get(workspaceId)?.value ?? LOADING) : NO_FEATURES,
    () => (workspaceId ? LOADING : NO_FEATURES),
  );
