import type { Env } from "./config.ts";
import { handle } from "./handler.ts";

export default {
  fetch: (request, env) =>
    handle(request, env, { fetch: (url, init) => fetch(url, init), now: () => Date.now() }),
} satisfies ExportedHandler<Env>;
