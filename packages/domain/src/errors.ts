import type { z } from "zod";
import type { ErrorCode } from "../../contracts/src/index.js";
export class DomainError extends Error {
 constructor(readonly code:z.infer<typeof ErrorCode>,readonly details:Record<string,unknown>={}){super(code);this.name="DomainError";}
}
