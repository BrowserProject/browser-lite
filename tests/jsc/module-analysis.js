// The loader needs both the declarations and the ordinary statements in the same parse.
let value = await Promise.resolve(40);
export function read() {
    return value;
}
value += 2;
if (read() !== 42)
    throw new Error("module binding after await");
print("OK module");
