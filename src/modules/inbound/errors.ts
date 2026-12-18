/**
 * Thrown by `inbound.service.listInboundAfter` when the `after` cursor names
 * an inbound email that no longer exists (#507): it was permanently deleted
 * or purged from the trash. A trashed cursor still works. The global
 * `.onError` handler in `src/app.ts` maps this to HTTP 422 with
 * `code: "CURSOR_NOT_FOUND"`; the consumer restarts from a timestamp with
 * `since`.
 */
export class InboundCursorNotFoundError extends Error {
  override readonly name = "InboundCursorNotFoundError";
  readonly status = 422;
  readonly code = "CURSOR_NOT_FOUND";

  constructor() {
    super(
      "The inbound email named by `after` no longer exists. Restart from a timestamp with `since`.",
    );
  }
}

/**
 * Thrown by the inbound list route when its query parameters cannot be
 * combined (#507): `after` and `since` together, or either with `page`.
 * Mapped to HTTP 422 with `code: "INVALID_LIST_QUERY"` by `src/app.ts`.
 */
export class InboundListQueryError extends Error {
  override readonly name = "InboundListQueryError";
  readonly status = 422;
  readonly code = "INVALID_LIST_QUERY";
}
