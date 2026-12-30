import { createServer, request } from "node:http";

// A server for the suite's public address: the JSON documents, by path and query, and the suite's own server, on
// suitePort, for everything else. Documents added later are served from then on.
export function serveDocuments(documents, suitePort) {
  const server = createServer((req, res) => {
    if (Object.hasOwn(documents, req.url)) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(documents[req.url]));
      return;
    }
    const { method, url: path, headers } = req;
    const suiteRequest = request({ host: "127.0.0.1", port: suitePort, method, path, headers }, (suiteResponse) => {
      res.writeHead(suiteResponse.statusCode, suiteResponse.headers);
      suiteResponse.pipe(res);
    });
    suiteRequest.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.pipe(suiteRequest);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", () => resolve(server));
  });
}
