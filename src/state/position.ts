export interface IPosition {
  addedAt: Date;
  loading: boolean;
  symbol: string;
  currentPrice: number;
  averageCost: number;
  totalShares: number;
  totalReturn: number;
  equity: number;
  contributedEquity: number;
  subscribed: boolean;
}

export interface IFinnhubPosition {
  p: number;
  v: number;
  t: number;
  s: string;
}

export interface IPositionDataPayload {
  currentPosition: IPosition | null;
  positions: IPosition[];
}

export interface IPositionData {
  loading: boolean;
  error?: Error;
  data: IPositionDataPayload;
}
