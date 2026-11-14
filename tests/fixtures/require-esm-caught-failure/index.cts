for (const name of ["throws", "user-range"]) {
  try { require(`./${name}.mjs`); }
  catch (error) { console.log(error.constructor.name, error.message); }
}
console.log("ok", require("./ok.mjs").value);
