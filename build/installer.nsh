; Included by electron-builder in the Windows web installer (target nsis-web, x64 + arm64).
; electron-builder's template checks for an ARM64 PC only when a 32-bit package also exists, so with just x64 and
; arm64 every PC, ARM included, would download the x64 package. Electron no longer ships 32-bit Windows builds, so we
; name the x64 package as the "32-bit" one: the template then picks ARM64 on ARM PCs and x64 on x64 PCs (32-bit
; Windows is not supported either way). Auto-updates already pick the package by the app's own architecture.
!ifdef APP_PACKAGE_URL
  !ifdef APP_ARM64_NAME
    !ifdef APP_64_NAME
      !ifndef APP_32_NAME
        !define APP_32_NAME "${APP_64_NAME}"
        !define APP_32_HASH "${APP_64_HASH}"
        !ifdef APP_64_UNPACKED_SIZE
          !ifndef APP_32_UNPACKED_SIZE
            !define APP_32_UNPACKED_SIZE "${APP_64_UNPACKED_SIZE}"
          !endif
        !endif
        !echo "SOUND FOH web installer: ARM64 PCs download ${APP_ARM64_NAME}, x64 PCs download ${APP_64_NAME}"
      !endif
    !endif
  !endif
!endif
