import { useRef } from "react";

export type SettledQueryView<T, E> = {
  scope: string;
  status: "initial" | "success" | "error";
  data: T | undefined;
  error: E | null;
};
export type QueryViewInput<T, E> = {
  data: T | undefined;
  error: E | null;
  isSuccess: boolean;
  isError: boolean;
  isFetching: boolean;
};

export function initialSettledQueryView<T, E>(
  scope: string
): SettledQueryView<T, E> {
  return { scope, status: "initial", data: undefined, error: null };
}

/** A background retry is not a new initial load. Only settled results change the view. */
export function resolveSettledQueryView<T, E>(
  scope: string,
  previous: SettledQueryView<T, E>,
  query: QueryViewInput<T, E>
): SettledQueryView<T, E> {
  const current =
    previous.scope === scope ? previous : initialSettledQueryView<T, E>(scope);
  if (
    current.status === "initial" &&
    query.data !== undefined &&
    !query.isSuccess
  ) {
    return {
      scope,
      status: query.isError ? "error" : "success",
      data: query.data,
      error: query.error,
    };
  }
  if (query.isSuccess) {
    if (current.status === "success" && current.data === query.data)
      return current;
    return { scope, status: "success", data: query.data, error: null };
  }
  if (query.isError && !query.isFetching) {
    const data = query.data === undefined ? current.data : query.data;
    if (
      current.status === "error" &&
      current.data === data &&
      current.error === query.error
    )
      return current;
    return { scope, status: "error", data, error: query.error };
  }
  return current;
}

/** Display cache only; query keys, authorization, polling and mutations stay unchanged. */
export function useSettledQueryView<T, E>(
  scope: string,
  query: QueryViewInput<T, E>
) {
  const last = useRef(initialSettledQueryView<T, E>(scope));
  const view = resolveSettledQueryView(scope, last.current, query);
  last.current = view;
  return view;
}
