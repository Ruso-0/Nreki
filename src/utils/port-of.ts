import type { Server } from "node:net";

/** The port that a server listens on. A pipe has a name instead, and a server that does not listen has nothing. */
export function portOf(server: Server): number {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("[NREKI] The server does not listen on a port");
    return address.port;
}

/** Starts a server on a free port that only this machine reaches, and gives the port. */
export function listenLocally(server: Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve(portOf(server)));
    });
}
