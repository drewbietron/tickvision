import React, { useContext, useState, useEffect } from "react";
import { Context } from "../state";

import { numberWithCommas } from "../lib/helpers/number-helper";

export default function AccountOverview() {
  const { state, dispatch } = useContext(Context);

  const [accountTotal, updateAccountTotal] = useState(0.0);
  const [returnTotal, updateReturnTotal] = useState(0.0);

  useEffect(() => {
    const totalReturns = state.positionData.data.positions.map(
      position => position.totalReturn
    );
    const totalEquity = state.positionData.data.positions.map(
      position => position.equity
    );
    console.log(totalReturns);
    console.log(totalEquity);
    console.log(state.positionData.data.positions);
    updateReturnTotal(
      totalReturns
        .filter(n => !!n)
        .reduce((a: any, b: any) => parseFloat(a) + parseFloat(b), 0)
    );
    updateAccountTotal(
      totalEquity
        .filter(n => !!n)
        .reduce((a: any, b: any) => parseFloat(a) + parseFloat(b), 0)
    );
  }, [
    state.positionData.data.positions.map(position => position.currentPrice)
  ]);
  console.log(accountTotal);

  function renderTotal(type: "totalReturn" | "equity") {
    state.positionData.data.positions.forEach(position => {
      if (isNaN(position[type])) return;
      console.log(position.symbol, position[type]);
    });

    return numberWithCommas(
      type === "totalReturn" ? returnTotal : accountTotal
    );
  }
  return (
    <section className="account">
      <figure>
        <div>
          <h2>Overall Return</h2>
          <h3>{renderTotal("totalReturn")}</h3>
        </div>
        <div>
          <h2>Account Equity</h2>
          <h3>{renderTotal("equity")}</h3>
        </div>
        <div>
          <h2>Total Positions</h2>
          <h3>{state.positionData.data.positions.length.toString()}</h3>
        </div>
      </figure>
    </section>
  );
}
