// Directory installations can provide their own command override. Git preparation replaces
// this default in the staged checkout with a command that uses the installed runtime.
export const sdkCommand: readonly [string, ...string[]] = [
	"paseo-copilot-sdk-runtime",
];
