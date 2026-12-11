"use server";
import { context } from "../context";

export async function submit(_previous: string, form: FormData) {
  await context(true);
  const value = form.get("value");
  // The form posts one text field; a missing or file value has no text to echo.
  return "NEXT-01 action:" + (typeof value === "string" ? value : "");
}
