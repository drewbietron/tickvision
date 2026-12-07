import { describe, expect, it, test } from "bun:test";
import { parseEnvFile, setEnvValues, withFileCredentials } from "./envFile";

describe("reading .env", () => {
  it("reads plain, quoted and exported values", () => {
    expect(
      parseEnvFile(
        [
          "A=one",
          'B="two words"',
          "C='three'",
          "export D=four",
          "  E = five  ",
          "# a comment",
          "",
          "F=six # trailing comment",
          'G="seven # not a comment"',
          "H=",
        ].join("\n")
      )
    ).toEqual({
      A: "one",
      B: "two words",
      C: "three",
      D: "four",
      E: "five",
      F: "six",
      G: "seven # not a comment",
      H: "",
    });
  });

  it("copes with Windows line endings", () => {
    expect(parseEnvFile("A=one\r\nB=two\r\n")).toEqual({ A: "one", B: "two" });
  });

  it("lets the last of two definitions win", () => {
    expect(parseEnvFile("A=old\nA=new")).toEqual({ A: "new" });
  });
});

describe("where credentials come from", () => {
  const file = 'OPENROUTER_API_KEY="from-the-file"\nTOPSTEP_API_KEY=file-key\nFEED=projectx\n';

  it("takes a credential from the file over one exported in the shell, and says so", () => {
    const r = withFileCredentials({ OPENROUTER_API_KEY: "stale-shell-key" }, file);
    expect(r.env.OPENROUTER_API_KEY).toBe("from-the-file");
    expect(r.overridden).toEqual(["OPENROUTER_API_KEY"]);
  });

  it("says nothing when the two agree, or when the shell has none", () => {
    expect(withFileCredentials({ OPENROUTER_API_KEY: "from-the-file" }, file).overridden).toEqual([]);
    const r = withFileCredentials({}, file);
    expect(r.overridden).toEqual([]);
    expect(r.env.TOPSTEP_API_KEY).toBe("file-key");
  });

  it("leaves every other setting to the command line", () => {
    const r = withFileCredentials({ FEED: "sim", DATA_DIR: "/tmp/x" }, file);
    expect(r.env.FEED).toBe("sim");
    expect(r.env.DATA_DIR).toBe("/tmp/x");
  });

  it("keeps the shell's credential when the file has none, or an empty one", () => {
    expect(withFileCredentials({ OPENROUTER_API_KEY: "shell" }, "FEED=sim\n").env.OPENROUTER_API_KEY).toBe("shell");
    expect(withFileCredentials({ OPENROUTER_API_KEY: "shell" }, "OPENROUTER_API_KEY=\n").env.OPENROUTER_API_KEY).toBe("shell");
  });

  it("changes nothing when there is no file", () => {
    const env = { OPENROUTER_API_KEY: "shell" };
    expect(withFileCredentials(env, null)).toEqual({ env, overridden: [] });
  });

  it("does not alter the environment it was given", () => {
    const env = { OPENROUTER_API_KEY: "shell" };
    withFileCredentials(env, file);
    expect(env.OPENROUTER_API_KEY).toBe("shell");
  });
});

describe("setEnvValues", () => {
  test("changes a value in place and keeps the rest", () => {
    const text = '# Topstep\nTOPSTEP_USERNAME="me"\nTOPSTEP_API_KEY="old"\nOTHER=1\n';
    const next = setEnvValues(text, { TOPSTEP_API_KEY: "new=" });
    expect(next).toBe('# Topstep\nTOPSTEP_USERNAME="me"\nTOPSTEP_API_KEY="new="\nOTHER=1\n');
    expect(parseEnvFile(next).TOPSTEP_API_KEY).toBe("new=");
  });

  test("adds a name that is not there", () => {
    const next = setEnvValues("A=1\n", { TOPSTEP_ALLOWED_ACCOUNTS: "1,2" });
    expect(next).toBe('A=1\nTOPSTEP_ALLOWED_ACCOUNTS="1,2"\n');
  });
});
