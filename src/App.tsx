import React, { useContext } from "react";

import { Context } from "./state/index";

import Position from "./components/position";
import AddPosition from "./components/add-position";
import PositionDetail from "./components/position-detail";
import AccountOverview from "./components/account-overview";

import { sleep } from "./lib/helpers/sleep-helper";

import { IPosition } from "./state/position";

import "./styles/container.scss";

function App() {
  const { state } = useContext(Context);

  function renderPositions() {
    if (!state.positionData.data.positions.length) return;

    const sortedPositions = state.positionData.data?.positions?.sort(
      (positionOne: IPosition, positionTwo: IPosition) => {
        if (positionOne.addedAt > positionTwo.addedAt) return -1;
        if (positionOne.addedAt < positionTwo.addedAt) return 1;
        return 0;
      }
    );

    return sortedPositions.map(position => {
      return <Position {...position} key={position.symbol} />;
    });
  }

  return (
    <div className="container">
      <section className="container__position">
        <AddPosition />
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
