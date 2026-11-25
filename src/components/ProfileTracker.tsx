import {type MouseEvent, useContext, useEffect} from 'react';

import {observer} from 'mobx-react-lite';

import type {ProfileTracker as ProfileTrackerRecord} from '../stores/ProfileStore';
import type SearchStore from '../stores/SearchStore';
import type TrackerStore from '../stores/TrackerStore';
import {RootContext} from '../stores/rootContext';

import TrackerRow from './TrackerRow';

import blankSvg from '../assets/img/blank.svg';

interface ProfileTrackerProps {
  profileTrackerStore: ProfileTrackerRecord;
  searchStore?: SearchStore;
}
interface TrackerProps {
  trackerStore: TrackerStore;
  profileTrackerStore: ProfileTrackerRecord;
  searchStore?: SearchStore;
}

const ProfileTracker = observer(function ProfileTracker({
  profileTrackerStore,
  searchStore,
}: ProfileTrackerProps) {
  const {trackers} = useContext(RootContext);
  const tracker = trackers.getTrackerById(profileTrackerStore.id);
  if (!tracker) {
    const name = profileTrackerStore.meta.name || 'Not found';
    return <TrackerRow id={profileTrackerStore.id} name={name} status="missing" />;
  }

  return (
    <Tracker
      profileTrackerStore={profileTrackerStore}
      trackerStore={tracker}
      searchStore={searchStore}
    />
  );
});

const Tracker = observer(function Tracker({
  trackerStore: tracker,
  profileTrackerStore,
  searchStore,
}: TrackerProps) {
  const root = useContext(RootContext);
  const trackerSearchStore = searchStore?.trackerSearch.get(tracker.id);

  useEffect(() => {
    tracker.attach();
    tracker.setProfileOptions(profileTrackerStore.options);
    return () => tracker.deattach();
  }, [profileTrackerStore, tracker]);

  function handleClick() {
    const wasSelected = root.profiles.isSelectedTracker(tracker.id);
    root.profiles.clearSelectedTrackers();
    if (!wasSelected) root.profiles.addSelectedTracker(tracker.id);
  }

  const authRequired = trackerSearchStore?.authRequired;
  let status: 'idle' | 'loading' | 'error' = 'idle';
  if (trackerSearchStore?.state === 'pending') status = 'loading';
  else if (!authRequired && trackerSearchStore?.state === 'error') status = 'error';

  let countText: string | undefined;
  if (searchStore && trackerSearchStore && !authRequired) {
    const count = searchStore.getResultCountByTrackerId(tracker.id);
    const visibleCount = searchStore.getVisibleResultCountByTrackerId(tracker.id);
    countText = count === visibleCount ? String(count) : visibleCount + '/' + count;
  }

  const httpStatus = trackerSearchStore?.httpStatus;
  const verificationRequired = trackerSearchStore?.errorCode === 'TRACKER_VERIFICATION_REQUIRED';
  let errorMessage = trackerSearchStore?.errorMessage;
  if (httpStatus) {
    errorMessage = chrome.i18n.getMessage('tracker_http_error', [String(httpStatus)]);
  } else if (trackerSearchStore?.errorCode === 'TRACKER_PARSE_ERROR') {
    errorMessage = chrome.i18n.getMessage('tracker_parse_error');
  }

  const siteUrl = tracker.meta.trackerURL;
  const loginUrl = authRequired?.url;
  const verificationUrl = trackerSearchStore?.verificationUrl;
  const canVisitSite = authRequired || verificationRequired || httpStatus === 403;

  function handleSiteVisit(event: MouseEvent<HTMLAnchorElement>) {
    const url = event.currentTarget.href;
    if (!searchStore || event.altKey || event.button > 1 || !/^https?:\/\//i.test(url)) return;
    event.preventDefault();
    const modifiedClick = event.button === 1 || event.ctrlKey || event.metaKey;
    void searchStore.openSiteForRetry(tracker.id, url, {
      active: !modifiedClick || event.shiftKey,
      newWindow: event.shiftKey && !modifiedClick,
    });
  }

  return (
    <TrackerRow
      id={tracker.id}
      name={tracker.meta.name}
      siteUrl={siteUrl}
      iconUrl={tracker.getIconUrl() || blankSvg}
      selected={root.profiles.isSelectedTracker(tracker.id)}
      status={status}
      login={
        authRequired
          ? {url: loginUrl && /^https?:\/\//i.test(loginUrl) ? loginUrl : siteUrl}
          : undefined
      }
      verificationRequired={verificationRequired}
      verificationUrl={
        verificationUrl && /^https?:\/\//i.test(verificationUrl) ? verificationUrl : siteUrl
      }
      onVisitSite={canVisitSite ? handleSiteVisit : undefined}
      errorMessage={errorMessage}
      count={countText}
      onSelect={handleClick}
      onRetry={searchStore ? () => void searchStore.retryTracker(tracker.id) : undefined}
    />
  );
});

export default ProfileTracker;
