; "Add to Lightbox" in Explorer's right-click menu, and Send to > Lightbox.
; Per user (HKCU), so it needs no admin rights. On Windows 11 the right-click entry is under
; "Show more options": the top-level menu needs a signed, packaged app.
;
; MultiSelectModel "Player" makes Explorer pass a whole selection to the verb. Without it the
; verb disappears once more than 15 files are selected. Explorer may start one process per file,
; and Lightbox gathers them into one import.
!macro addVerb KEY
  WriteRegStr HKCU "${KEY}" "MUIVerb" "Add to Lightbox"
  WriteRegStr HKCU "${KEY}" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "${KEY}" "MultiSelectModel" "Player"
  WriteRegStr HKCU "${KEY}\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --add "%1"'
!macroend

!macro customInstall
  !insertmacro addVerb "Software\Classes\SystemFileAssociations\image\shell\Lightbox.Add"
  !insertmacro addVerb "Software\Classes\SystemFileAssociations\video\shell\Lightbox.Add"
  !insertmacro addVerb "Software\Classes\Directory\shell\Lightbox.Add"
  CreateShortCut "$SENDTO\Lightbox.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--add" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0
!macroend

; Removes what the app registered for itself. Skipped during updates, so an update keeps it all.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\image\shell\Lightbox.Add"
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\video\shell\Lightbox.Add"
    DeleteRegKey HKCU "Software\Classes\Directory\shell\Lightbox.Add"
    Delete "$SENDTO\Lightbox.lnk"
  ${endIf}
!macroend
