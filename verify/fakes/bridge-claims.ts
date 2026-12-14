export function bridgeClaims(clockOffsetMs: number, nonces: Set<string>) {
  return (claims: Record<string, unknown>) => {
    const { iat, exp, jti, requestId } = claims;
    const now = Math.floor((Date.now() + clockOffsetMs) / 1000);
    if (
      typeof iat !== "number" ||
      !Number.isInteger(iat) ||
      iat < 0 ||
      iat > now + 5 ||
      typeof exp !== "number" ||
      !Number.isInteger(exp) ||
      exp <= now ||
      exp <= iat ||
      exp - iat > 55 ||
      typeof jti !== "string" ||
      !/^[A-Za-z0-9_-]{22,128}$/.test(jti) ||
      nonces.has(jti) ||
      typeof requestId !== "string" ||
      requestId.length === 0 ||
      requestId.length > 128
    )
      throw new Error("invalid bridge assertion claims");
    nonces.add(jti);
    return { iat, requestId };
  };
}
