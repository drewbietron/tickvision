export function numberWithCommas(x: any) {
  if (!x && x !== 0) return "--";

  return Number.parseFloat(x)
    .toFixed(2)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
