import type { ApiError } from "../../contracts/src/index.js";
export class DomainError extends Error {
 constructor(readonly code:ApiError["error"]["code"],readonly details:Record<string,unknown>={}){super(code);this.name="DomainError";}
}
