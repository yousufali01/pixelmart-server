/** Uniform success envelope: { success: true, data, meta? } */
export function ok(res, data, meta, status = 200) {
  const body = { success: true, data };
  if (meta !== undefined) body.meta = meta;
  return res.status(status).json(body);
}

/** 201 Created variant of ok(). */
export function created(res, data, meta) {
  return ok(res, data, meta, 201);
}
