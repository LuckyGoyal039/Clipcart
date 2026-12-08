/** Pure file checks for Dropzone (unit-tested). */
export type FileRules = {
  /** MIME types ("image/jpeg"), wildcards ("image/*") or extensions (".heic"). Empty = anything. */
  accept?: string[];
  maxSizeBytes?: number;
  /** Total the user may have; `already` counts files picked before. */
  maxFiles?: number;
};

export type Rejection = { file: File; reason: string };

function matches(file: File, accept: string[]) {
  if (!accept.length) return true;
  const name = file.name.toLowerCase();
  const type = (file.type || "").toLowerCase();
  return accept.some((a) => {
    const rule = a.trim().toLowerCase();
    if (rule.startsWith(".")) return name.endsWith(rule);
    if (rule.endsWith("/*")) return type.startsWith(rule.slice(0, -1));
    return type === rule;
  });
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function validateFiles(files: File[], rules: FileRules, already = 0): { accepted: File[]; rejected: Rejection[] } {
  const accepted: File[] = [];
  const rejected: Rejection[] = [];
  for (const file of files) {
    if (!matches(file, rules.accept ?? [])) rejected.push({ file, reason: `${file.name}: this file type is not supported` });
    else if (rules.maxSizeBytes != null && file.size > rules.maxSizeBytes)
      rejected.push({ file, reason: `${file.name}: larger than ${formatBytes(rules.maxSizeBytes)}` });
    else if (file.size === 0) rejected.push({ file, reason: `${file.name}: the file is empty` });
    else if (rules.maxFiles != null && already + accepted.length >= rules.maxFiles)
      rejected.push({ file, reason: `${file.name}: only ${rules.maxFiles} files allowed` });
    else accepted.push(file);
  }
  return { accepted, rejected };
}
