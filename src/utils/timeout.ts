import axios, { AxiosInstance, CreateAxiosDefaults } from "axios";

import { ProviderError } from "@meshsdk/common";

import { ProviderOptions } from "../types/provider-options";

const DEFAULT_TIMEOUT_MS = 30_000;

/** A timer that is set to more than this ends at once */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** The timeout from the options of a provider */
export const timeoutOf = ({
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: ProviderOptions = {}): number => {
  if (!(timeoutMs >= 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new Error(`timeoutMs must be from 0 to ${MAX_TIMEOUT_MS}`);
  }
  return timeoutMs;
};

/** The options among the arguments of a constructor with several forms: the only object there */
export const optionsIn = <T extends ProviderOptions>(
  args: unknown[],
): T | undefined =>
  args.find((arg): arg is T => typeof arg === "object" && arg !== null);

/** An HTTP client that waits for an answer no longer than the options say */
export const createClient = (
  config: CreateAxiosDefaults,
  options?: ProviderOptions,
): AxiosInstance => axios.create({ ...config, timeout: timeoutOf(options) });

/**
 * Does something that has to end within a timeout, where axios is not used
 * @param label What the message of the error begins with
 * @param timeoutMs 0 for no limit
 * @param work Gets a signal that tells it to stop
 */
export const withTimeout = async <T>(
  label: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const controller = new AbortController();
  // It starts before the timer, so a timeout of its own that is as long ends first
  const result = work(controller.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    if (timeoutMs === 0) return;
    timer = setTimeout(() => {
      const message = `${label}: timeout of ${timeoutMs}ms exceeded`;
      reject(new ProviderError(message, { kind: "unavailable" }));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([result, late]);
  } finally {
    clearTimeout(timer);
  }
};
