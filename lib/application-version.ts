import manifest from "@/update-manifest.json"

// The running build owns its release; failed updater status must not override it.
export const APPLICATION_RELEASE = manifest.release
