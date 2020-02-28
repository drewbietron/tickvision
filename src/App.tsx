import React, { useContext, useState } from "react";

import Position from "./components/position";
import AddPosition from "./components/add-position";
import PositionDetail from "./components/position-detail";
import AccountOverview from "./components/account-overview";

import { Context } from "./state/index";
import { IPosition } from "./state/position";

import "./styles/container.scss";

function App() {
  const { state } = useContext(Context);
  const [sort, updateSort] = useState<"added" | "equity" | "return" | "price">(
    "added"
  );

  function sortedPositions() {
    switch (sort) {
      case "added":
        return state.positionData.data?.positions
          ?.concat()
          .sort((positionOne: IPosition, positionTwo: IPosition) => {
            return (
              parseFloat(positionTwo.addedAt.toString()) -
              parseFloat(positionOne.addedAt.toString())
            );
          });
      case "price":
        return state.positionData.data?.positions
          ?.concat()
          .sort((positionOne: IPosition, positionTwo: IPosition) => {
            return positionTwo.currentPrice - positionOne.currentPrice;
          });
      case "equity":
        return state.positionData.data?.positions
          ?.concat()
          .sort((positionOne: IPosition, positionTwo: IPosition) => {
            return positionTwo.equity - positionOne.equity;
          });
      case "return":
        return state.positionData.data?.positions
          ?.concat()
          .sort((positionOne: IPosition, positionTwo: IPosition) => {
            return positionTwo.totalReturn - positionOne.totalReturn;
          });
      default:
        return state.positionData.data.positions;
    }
  }

  function renderPositions() {
    if (!state.positionData.data.positions.length) return;

    return sortedPositions().map(position => {
      return <Position {...position} key={position.symbol} sort={sort} />;
    });
  }

  return (
    <div className="container">
      <section className="container__position">
        <AddPosition />
        <button onClick={() => updateSort("equity")}>equity</button>
        <button onClick={() => updateSort("return")}>return</button>
        <button onClick={() => updateSort("added")}>added</button>
        <button onClick={() => updateSort("price")}>price</button>
        {renderPositions()}
      </section>
      <section className="container__info">
        {state.positionData.data.currentPosition ? (
          <PositionDetail {...state.positionData.data.currentPosition} />
        ) : (
          <AccountOverview />
        )}
      </section>
    </div>
  );
}

export default App;
