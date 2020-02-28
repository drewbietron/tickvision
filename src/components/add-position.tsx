import React, { useContext, useState, useEffect } from "react";
import { Context, EActionType } from "../state/index";
import Papa from "papaparse";

import "../styles/position-form.scss";
import { IPosition } from "../state/position";
import { client } from "./finnhub-client";

export default function AddPosition() {
  const { state, dispatch } = useContext(Context);
  const [showForm, toggleShowForm] = useState(
    state.positionData.data.positions.length === 0
  );
  const [symbol, updateSymbol] = useState("");
  const [totalShares, updateTotalShares] = useState("");
  const [averageCost, updateAverageCost] = useState("");
  const [positionFile, updatePositionFile] = useState<{
    positionFile: string | File | any;
  }>({ positionFile: "" });

  useEffect(() => {
    toggleShowForm(state.positionData.data.positions.length === 0);
  }, [state.positionData.data.positions.length]);

  function hasValidForm() {
    return !!symbol && !!totalShares && !!averageCost;
  }

  function clearForm() {
    updateSymbol("");
    updateTotalShares("");
    updateAverageCost("");
  }

  async function handleAddPosition(e: React.FormEvent) {
    if (
      state.positionData.data.positions.find(
        position => position.symbol === symbol
      )
    ) {
      return;
    }

    e.preventDefault();
    addPosition({
      symbol,
      totalShares: parseInt(totalShares, 10),
      averageCost: parseFloat(averageCost)
    });
  }

  async function addPosition(position: Partial<IPosition>) {
    const symbolToAdd = position.symbol || symbol;

    await dispatch({
      type: EActionType.POSITION__ADD_POSITION,
      payload: {
        symbol: symbolToAdd.trim(),
        totalShares: position.totalShares,
        averageCost: position.averageCost
      }
    });

    const payload = JSON.stringify({
      type: "subscribe",
      symbol: symbolToAdd.trim()
    });

    try {
      if (state.finnhubClientInitialized) {
        client.send(payload);
      }
      console.log(`Subscribing to`, symbolToAdd);
    } catch (e) {
      console.error(`Error subscribing to ${symbolToAdd}`, e);
    }

    toggleShowForm(false);
    clearForm();
  }

  function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files && e.target.files[0];

    if (!file) return;
    updatePositionFile({ positionFile: file });
    console.log("Uploaded", positionFile);

    if (file.type === "text/csv") {
      Papa.parse(file, {
        complete: results => {
          uploadParsedResults(results);
        }
      });
    }
  }

  function uploadParsedResults(results: Papa.ParseResult) {
    results.data.forEach((result, index) => {
      if (!!result[0] && !!result[1] && !!result[2]) {
        setTimeout(() => {
          return addPosition({
            symbol: result[0],
            totalShares: result[1],
            averageCost: result[2]
          });
        }, index * 250);
      }

      return false;
    });
  }

  return showForm ? (
    <section className="position-form__container">
      <form
        className="position-form__form"
        onSubmit={e => handleAddPosition(e)}
      >
        <label htmlFor="symbol">Symbol</label>
        <input
          autoFocus
          type="text"
          id="symbol"
          placeholder="The stock symbol (AMZN)"
          value={symbol}
          onChange={e => updateSymbol(e.target.value.toUpperCase())}
        />
        <label htmlFor="total-shares">Total Shares</label>
        <input
          type="number"
          id="total-shares"
          placeholder="The total amount of shares you own"
          value={totalShares}
          onChange={e => updateTotalShares(e.target.value)}
        />
        <label htmlFor="average-cost">Average Cost</label>
        <input
          type="number"
          id="average-cost"
          step="0.01"
          placeholder="The average cost you've purchased at"
          value={averageCost}
          onChange={e => updateAverageCost(e.target.value)}
        />
        <button
          className="position-form__button position-form__button--submit"
          disabled={!hasValidForm()}
          type="submit"
        >
          Add Position
        </button>
        <input
          type="file"
          name="file"
          id="file"
          className="position-form__file"
          onChange={e => {
            handleFileUpload(e);
          }}
        />
        <label htmlFor="file">Upload Positions CSV</label>
        <button
          className="position-form__button position-form__button--close"
          onClick={() => toggleShowForm(false)}
        >
          Close
        </button>
      </form>
    </section>
  ) : (
    <button
      className="position-form__button position-form__button--add"
      onClick={() => toggleShowForm(true)}
    >
      Add Position
    </button>
  );
}
