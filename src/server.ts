import { app } from "./app";

const port = Number(process.env.PORT ?? 3000);

app.listen(port, () => {
  console.log(`Alcovia tool layer listening on http://localhost:${port}`);
});
