import { createHash, randomUUID } from "node:crypto";
/** 公共业务命令；维护命令由 CLI 单独处理。 */
export const commands = ["create", "join", "leave", "query", "send", "update"];
/** 错误附带机器可读原因；冲突和空结果从不混用。 */
export class CollabError extends Error {
    code;
    info;
    constructor(code, message, info = {}) {
        super(message);
        this.name = "CollabError";
        this.code = code;
        this.info = info;
    }
}
/** 输入断言保留具体字段或冲突原因。 */
export function requireValue(condition, code, message, info = {}) {
    if (!condition)
        throw new CollabError(code, message, info);
}
/** 只接受 JSON 对象，拒绝数组和空值。 */
export function object(value, name) {
    requireValue(value !== null && typeof value === "object" && !Array.isArray(value), "INPUT", `${name} 必须是对象`);
    return value;
}
/** 字符串上限按 UTF-8 字节计算，正文可显式允许空串。 */
export function text(value, name, max = 1024, allowEmpty = false) {
    requireValue(typeof value === "string" && (allowEmpty || value.trim().length > 0), "INPUT", `${name} 必须是字符串`);
    requireValue(!value.includes("\0") && Buffer.byteLength(value) <= max, "INPUT", `${name} 含 NUL 或超过 ${max} 字节`);
    return value;
}
/** 可选字段仍验证类型，不把空串视为缺失。 */
export function optionalText(input, name, max = 1024) {
    return input[name] === undefined ? undefined : text(input[name], name, max);
}
/** UUID 同时可安全用作文件名及未来的 Git ref 组成部分。 */
export function uuid(value, name) {
    const result = text(value, name, 36);
    requireValue(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(result), "INPUT", `${name} 必须是小写 UUID`);
    return result;
}
/** 非负安全整数；SQL 序号与分页偏移不能接受浮点或溢出。 */
export function integer(value, name, fallback, max = Number.MAX_SAFE_INTEGER) {
    if (value === undefined)
        return fallback;
    requireValue(typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max, "INPUT", `${name} 必须是 0..${max} 的整数`);
    return value;
}
/** 明确的枚举校验用于状态和子命令。 */
export function choice(value, name, choices) {
    requireValue(typeof value === "string" && choices.includes(value), "INPUT", `${name} 必须是 ${choices.join(", ")}`);
    return value;
}
/** 缺省布尔值为 false，字符串 true 不被隐式接受。 */
export function flag(input, name) {
    requireValue(input[name] === undefined || typeof input[name] === "boolean", "INPUT", `${name} 必须是布尔值`);
    return input[name] === true;
}
/** 序号零是唯一不带事件 UUID 的起点。 */
export function anchor(value) {
    if (value === undefined)
        return { seq: 0, event_id: null };
    const data = object(value, "after");
    const seq = integer(data.seq, "after.seq", 0);
    requireValue(data.seq !== undefined, "INPUT", "after.seq 缺失");
    if (seq === 0) {
        requireValue(data.event_id === null, "INPUT", "零锚点的 event_id 必须是 null");
        return { seq, event_id: null };
    }
    return { seq, event_id: uuid(data.event_id, "after.event_id") };
}
/** 规范序列化只改变对象键顺序，保留数组顺序与实际请求语义。 */
export function canonical(value) {
    if (Array.isArray(value))
        return `[${value.map(canonical).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const data = value;
        return `{${Object.keys(data).filter(key => data[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(data[key])}`).join(",")}}`;
    }
    return JSON.stringify(value);
}
/** 请求指纹使用确定性的 SHA-256 表示。 */
export function digest(value) {
    return createHash("sha256").update(value).digest("hex");
}
/** 新实体、世代和维护操作均使用随机 UUID。 */
export const newId = randomUUID;
/** 摘要为可识别的节选，不调用模型，不截断 UTF-16 代理对。 */
export function excerpt(value, max = 160) {
    const chars = Array.from(value);
    return chars.length <= max ? value : chars.slice(0, max).join("") + "…";
}
/** 统一错误输出供 CLI 和 Pi 适配器复用。 */
export function failure(error) {
    if (error instanceof CollabError)
        return { ok: false, error: { code: error.code, message: error.message, ...error.info } };
    const message = error instanceof Error ? error.message : String(error);
    const code = /database is locked|SQLITE_BUSY/.test(message) ? "BUSY" : "FAILED";
    return { ok: false, error: { code, message } };
}
/** UTF-16 正文分页不拆代理对；预算覆盖元数据和最终 JSON 转义。 */
export function bodyPage(body, request, metadata, budget = 12 * 1024) {
    const offset = integer(request.offset, "offset", 0, body.length);
    const size = integer(request.limit, "limit", 4096, 32 * 1024);
    requireValue(size > 0, "INPUT", "limit 必须大于零");
    requireValue(!(offset > 0 && /[\uDC00-\uDFFF]/.test(body[offset] || "")), "INPUT", "offset 不能位于 Unicode 代理对中间");
    let end = Math.min(body.length, offset + size);
    const result = () => ({ ...metadata, body: body.slice(offset, end), offset, next_offset: end < body.length ? end : null, total_characters: body.length });
    while (end > offset) {
        if (end < body.length && /[\uDC00-\uDFFF]/.test(body[end]))
            end--;
        if (Buffer.byteLength(JSON.stringify({ ok: true, ...result() })) <= budget)
            break;
        end = offset + Math.floor((end - offset) / 2);
    }
    requireValue(end > offset || offset === body.length, "OUTPUT_BUDGET", "元数据过长，无法展开正文");
    return result();
}
