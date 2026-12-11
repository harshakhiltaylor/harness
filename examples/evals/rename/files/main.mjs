import { getUser, getUserName } from "./users.mjs";
export const describe = (id) => `${getUserName(id)} (${getUser(id) ? "known" : "unknown"})`;
