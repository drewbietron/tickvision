export function removeItemFromArray(index: number, array: any[]) {
  return array.filter((_, i) => i !== index);
}
