This project was bootstrapped with [Create React App](https://github.com/facebook/create-react-app).

## Tick Vision

Check out your portfolio using this simple app. View metrics such as your total equity and your total return of your entire portfolio, or on a per position basis.

Positions update using the Finnhub API.

## Getting Started

Run `yarn start` with your [Finnhub API token](https://finnhub.io/dashboard) set as environment variable `REACT_APP_FINNHUB_TOKEN` to get started. The app is set up to use the free tier API and is limited to 30 calls per second. The app has been somewhat optimized to account for this and throttles certain requests that eat up your API call allotment quickly. Feel free to submit a PR that uses the paid tiers which gives you access to cool things such as [Tick data](https://finnhub.io/docs/api#stock-tick)

## Uploading Positions

To get started, add some info on a position you hold. For all stats to properly hydrate, you'll need the average cost of your position and the total shares you own.

## Upload Positions via CSV

You can upload your positions via CSV using the following format in [this template]("./position-template.csv")
