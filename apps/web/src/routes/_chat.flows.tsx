import { createFileRoute } from "@tanstack/react-router";

import { FlowsPage } from "../components/t3Flow/FlowsPage";
import { flowsSearchFromUrl } from "../components/t3Flow/flowsSearch.logic";

export const Route = createFileRoute("/_chat/flows")({
  validateSearch: flowsSearchFromUrl,
  component: FlowsPage,
});
