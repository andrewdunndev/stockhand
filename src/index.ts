import { type Env, serve, tick } from "./app";
import { identify } from "./identity";

export default {
	fetch: (request, env, ctx) => serve(request, env, ctx, identify),
	scheduled: (_event, env) => tick(env),
} satisfies ExportedHandler<Env>;
