const users = [{ id: 1, name: "Ada" }, { id: 2, name: "Lin" }];
export const getUser = (id) => users.find((u) => u.id === id);
export const getUserName = (id) => getUser(id)?.name ?? "nobody";
