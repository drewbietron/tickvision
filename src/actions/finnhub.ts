import { sleep } from "../lib/helpers/sleep-helper";

export async function fetchV1Api(
  stockSymbol: string,
  info?: "quote" | "company"
) {
  let url;
  switch (info) {
    case "quote":
      url = "quote";
      break;
    case "company":
      url = "stock/profile";
      break;
    default:
      url = "quote";
      break;
  }
  try {
    const req = await fetch(
      `https://finnhub.io/api/v1/${url}?symbol=${stockSymbol}&token=bp8pikfrh5racm7obulg`
    );

    if (req.status === 200) {
      const data = await req.json();
      return data;
    } else if (req.status === 429) {
      throw new Error("Exceeded API Limit. Hang tight");
    }
  } catch (e) {
    console.error("Error with V1 Finnhubb", e);
    throw new Error(e);
  }
}
