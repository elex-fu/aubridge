export const isAbsoluteLocalPath = (value: string) => /^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(value.trim());
