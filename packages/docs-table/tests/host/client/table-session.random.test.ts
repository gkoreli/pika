/** The tests of the client in `packages/documents`, against the real server half. */
import { vi } from "vitest";

vi.mock("../../../../documents/tests/fake-table-server.ts", () => import("./real-table-server.ts"));
await import("../../../../documents/tests/table-session.random.test.ts");
