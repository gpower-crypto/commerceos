export class DomainError extends Error {
 constructor(readonly code:"NOT_FOUND"|"FORBIDDEN"|"STOCK_CONFLICT"|"INVALID_TRANSITION"|"IDEMPOTENCY_MISMATCH"|"INVENTORY_REVIEW_REQUIRED",readonly details:Record<string,unknown>={}){super(code);this.name="DomainError";}
}
