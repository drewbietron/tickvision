import React, { useContext, useState, useEffect } from "react";
import { Context } from "../state";

import { numberWithCommas } from "../lib/helpers/number-helper";

export default function AccountOverview() {
  const { state } = useContext(Context);

  function totalPositions() {
    return state.positionData.data.positions.length;
  }

  function sum(array: any[], key: any) {
    return array.reduce((a: any, b: any) => a + (b[key] || 0), 0);
  }

  function renderTotalEquity() {
    return numberWithCommas(sum(state.positionData.data.positions, "equity"));
  }

  function renderTotalReturn() {
    if (!totalPositions()) return;

    return numberWithCommas(
      sum(state.positionData.data.positions, "totalReturn")
    );
  }

  return (
    <section className="account">
      <figure>
        <div>
          <h2>Overall Return</h2>
          <h3>{renderTotalReturn()}</h3>
        </div>
        <div>
          <h2>Account Equity</h2>
          <h3>{renderTotalEquity()}</h3>
        </div>
        <div>
          <h2>Total Positions</h2>
          <h3>{totalPositions().toString()}</h3>
        </div>
      </figure>
    </section>
  );
}
