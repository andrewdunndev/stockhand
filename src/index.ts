import pkg from "../package.json";

export default {
	fetch(request) {
		const { pathname } = new URL(request.url);
		if (request.method === "GET" && pathname === "/healthz") {
			return Response.json({ version: pkg.version });
		}
		return new Response("not found\n", { status: 404 });
	},
} satisfies ExportedHandler;
