import React from "react";
import ReactDOM from "react-dom";
import App from "./App";
import LogRocket from "logrocket";

import "./styles/reset.scss";

import { ContextProvider } from "./state/index";
LogRocket.init("ryw34v/tickvision");

ReactDOM.render(
  <ContextProvider>
    <App />
  </ContextProvider>,
  document.getElementById("root")
);
