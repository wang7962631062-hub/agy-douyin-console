/**
 * 出站公开发评敏感内容审计模块 (src/sensitive.js)
 *
 * 拦截本机路径、疑似 Token/密码/密钥赋值文本，防止任何敏感凭据误发至抖音公开评论区。
 */

export function normalizeSensitiveText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '');
}

export function sensitiveTextForms(value) {
  const canonical = normalizeSensitiveText(value);
  const compact = (text) => text.replace(/[\s._-]+/g, '');
  const forms = new Set([canonical, compact(canonical)]);
  for (const form of [...forms]) {
    for (const match of form.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) {
      const raw = match[0].replace(/-/g, '+').replace(/_/g, '/');
      const padded = raw.replace(/=+$/, '');
      if (padded.length % 4 === 1) continue;
      const buffer = Buffer.from(padded, 'base64');
      if (buffer.length === 0) continue;
      if (buffer.toString('base64').replace(/=+$/, '') !== padded) continue;
      const decoded = buffer.toString('utf8');
      if (!Buffer.from(decoded, 'utf8').equals(buffer)) continue;
      const text = normalizeSensitiveText(decoded);
      forms.add(text);
      forms.add(compact(text));
    }
  }
  return [...forms];
}

const BASE_SENSITIVE_RE = /((?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]+|\\\\[^\\\s"'<>|]+\\[^\s"'<>|]+|(?<![A-Za-z0-9])(?:\/home\/|\/Users\/|\/etc\/|\/var\/|\/root\/)[^\s"'<>|]*|(?:token|密码|密钥|口令|password|passwd|secret|api[_-]?key|authorization|bearer|access[_-]?key|credential|cookie|sessionid)["']?(?:\s*(?:[:=：]|是|为)\s*["']?[^\s，。；、"']{3,}|\s+[A-Za-z0-9_\-./]{3,}))/i;

export const SENSITIVE_RE = new class StructuredSensitiveRegExp extends RegExp {
  test(value) {
    return sensitiveTextForms(value).some((form) => BASE_SENSITIVE_RE.test(form));
  }
}(BASE_SENSITIVE_RE.source, BASE_SENSITIVE_RE.flags);
