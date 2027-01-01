export function resolveM3DAsset(src, item) {
  const itemKey = typeof item === 'string' ? item : (item?.key || item?.label);
  const listedItem = item?.data
    ? item
    : itemKey
      ? (src.listM3D?.() || []).find((candidate) =>
        candidate.key === itemKey || candidate.label === itemKey
      )
      : null;

  if (!listedItem) {
    throw new Error(`Unable to resolve M3D asset "${itemKey || 'unknown'}".`);
  }
  if (listedItem === item || typeof item !== 'object' || !item) return listedItem;

  return { ...listedItem, ...item, data: listedItem.data };
}
