import { serve } from "./auth.mjs";

export default {
  fetch(request, env) {
    return serve(request, env, "l1_worker");
  },
};
