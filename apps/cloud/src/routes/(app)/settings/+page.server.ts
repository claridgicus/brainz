/** /settings was the service-keys page; it now lives on /account with the account's other settings. */
import { redirect } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = () => redirect(308, "/account");
