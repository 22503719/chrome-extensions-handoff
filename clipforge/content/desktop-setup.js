document.getElementById('download').onclick = async () => {
  const status = document.getElementById('status');
  try {
    // Use a self-contained URL; downloads must survive the setup tab closing.
    const response = await fetch(chrome.runtime.getURL('desktop/ClipForge-Desktop-Windows.zip'));
    if (!response.ok) throw new Error('Installer package is missing');
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = ''; for (const value of bytes) binary += String.fromCharCode(value);
    const id = await chrome.downloads.download({url:'data:application/zip;base64,'+btoa(binary),filename:'ClipForge-Desktop-Windows.zip',saveAs:true});
    status.textContent='Saving installer…';
    const changed = change => {
      if (change.id !== id) return;
      if (change.state?.current === 'complete') { status.textContent='Installer saved. Extract the ZIP and run Install.cmd, then enable automatic downloads in the panel.'; chrome.downloads.onChanged.removeListener(changed); }
      if (change.state?.current === 'interrupted') { status.textContent='Installer could not be saved: '+(change.error?.current || 'Check your download folder and retry.'); chrome.downloads.onChanged.removeListener(changed); }
    };
    chrome.downloads.onChanged.addListener(changed);
    const [current] = await chrome.downloads.search({id});
    if (current) changed({id,state:{current:current.state},error:{current:current.error}});
  } catch(error) {status.textContent='Could not save installer: '+error.message;}
};
