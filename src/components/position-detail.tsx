import React, { useEffect, useState } from "react";

import { fetchV1Api } from "../actions/finnhub";
import { IPosition } from "../state/position";

import "../styles/details.scss";

interface ICompanyDetails {
  address: string;
  city: string;
  country: string;
  currency: string;
  cusip: string;
  description: string;
  employeeTotal: string;
  exchange: string;
  ggroup: string;
  gind: string;
  gsector: string;
  gsubind: string;
  ipo: string;
  isin: string;
  marketCapitalization: number;
  naics: string;
  naicsNationalIndustry: string;
  naicsSector: string;
  naicsSubsector: string;
  name: string;
  phone: string;
  sedol: string;
  shareOutstanding: number;
  state: string;
  ticker: string;
  weburl: string;
}

export default function PositionDetail(props: IPosition) {
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [companyDetails, setCompanyDetails] = useState<ICompanyDetails | null>(
    null
  );

  useEffect(() => {
    loadPositionDetails();
  }, [props.symbol]);

  async function loadPositionDetails() {
    if (loading || companyDetails?.ticker === props.symbol) return;
    setLoading(true);
    setCompanyDetails(null);
    console.log("here fetching", props.symbol);

    try {
      const resp = await fetchV1Api(props.symbol, "company");
      setCompanyDetails(resp);
      setLoading(false);
      setLoaded(true);
    } catch (e) {
      setLoaded(true);
      return setCompanyDetails(null);
    }
  }

  if (loaded && companyDetails) {
    return (
      <section className="details">
        <div className="details__container">
          <header>
            <h1>{companyDetails.name}</h1>
            <h2>{props.symbol}</h2>
            <p>{companyDetails.description}</p>
          </header>
        </div>
      </section>
    );
  }

  return (
    <section className="details details--loading">
      <div className="details__container">
        <header>
          <h1>&nbsp;</h1>
          <h2>&nbsp;</h2>
          <p></p>
          <p></p>
          <p></p>
          <p></p>
          <p></p>
        </header>
      </div>
    </section>
  );
}
