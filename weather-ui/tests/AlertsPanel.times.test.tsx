import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import AlertsPanel, { WeatherAlert, WeatherData } from '../src/AlertsPanel';

/**
 * The selected alert's times, in the full-screen bulletin.
 *
 * A malformed `effective` or `ends` used to print "Invalid Date", and any alert
 * with no `ends` read "Until further notice" -- including the advisories the
 * apps infer from forecast wording, which do have an end the app does not know.
 * Severity and urgency, when absent, were filled in as "Moderate" and
 * "Immediate", which no one had said.
 */
const withAlert = (alert: WeatherAlert): WeatherData => ({
  locName: 'Block Island Sound',
  source: 'NWS',
  alerts: [alert],
  periods: [],
});

const openBulletin = (alert: WeatherAlert) => {
  render(<AlertsPanel weatherData={withAlert(alert)} lastSync={Date.now()} tempUnit="F" />);
  fireEvent.click(screen.getByText('Bulletin'));
};

describe('AlertsPanel bulletin times', () => {
  it('drops a malformed effective time rather than printing Invalid Date', () => {
    openBulletin({ event: 'Gale Warning', headline: 'x', senderName: 'NWS Boston/Norton MA', effective: 'soon', ends: 'later' });
    expect(screen.queryByText(/Invalid Date/)).toBeNull();
    expect(screen.queryByText('Effective')).toBeNull();
    expect(screen.getByText('Until further notice')).toBeInTheDocument();
  });

  it('prints a valid end, on the 24-hour clock', () => {
    const ends = '2026-10-31T22:00:00Z';
    openBulletin({ event: 'Gale Warning', headline: 'x', senderName: 'NWS Boston/Norton MA', ends });
    const shown = screen.getByText('Effective until').nextElementSibling!.textContent!;
    const d = new Date(ends);
    expect(shown).toContain(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
    expect(shown).not.toMatch(/[AP]M/i);
  });

  it('keeps "Until further notice" for an NWS alert that gives no end', () => {
    openBulletin({ event: 'Gale Warning', headline: 'x', senderName: 'NWS Boston/Norton MA' });
    expect(screen.getByText('Until further notice')).toBeInTheDocument();
  });

  it('says the end is not given for an advisory inferred from the forecast, naming the period', () => {
    openBulletin({ event: 'Small Craft Advisory', headline: 'x', severity: 'Moderate', urgency: 'Expected', forecastPeriod: 'Tonight' });
    expect(screen.queryByText('Until further notice')).toBeNull();
    expect(screen.getByText('Not given. Inferred from the forecast for Tonight')).toBeInTheDocument();
  });

  it('says "Not given" for an inferred advisory with no period, and for a missing severity or urgency', () => {
    openBulletin({ event: 'Gale Warning', headline: 'x' });
    expect(screen.queryByText('Until further notice')).toBeNull();
    expect(screen.queryByText(/Moderate|Immediate/)).toBeNull();
    expect(screen.getAllByText(/Not given/).length).toBeGreaterThanOrEqual(3);
  });
});

describe('AlertsPanel warnings list', () => {
  const alerts: WeatherAlert[] = [
    { event: 'Flood Watch', headline: 'flood', severity: 'Severe' },
    { event: 'Heat Advisory', headline: 'heat', severity: 'Moderate' },
    { event: 'Gale Warning', headline: 'gale', severity: 'Moderate' },
  ];
  const data: WeatherData = { ...withAlert(alerts[0]), marineZone: 'ANZ236', alerts };

  it('lists every warning in force, marine first, and never counts the rest', () => {
    const { container } = render(<AlertsPanel weatherData={data} lastSync={Date.now()} tempUnit="F" />);
    expect(Array.from(container.querySelectorAll('li')).map((li) => li.textContent)).toEqual([
      '•Gale Warning', '•Flood Watch', '•Heat Advisory',
    ]);
    expect(screen.queryByText(/more warnings/)).toBeNull();
  });

  it('opens the bulletin on the first of them, and names the area once', () => {
    render(<AlertsPanel weatherData={data} lastSync={Date.now()} tempUnit="F" />);
    fireEvent.click(screen.getByText('Bulletin'));
    expect(screen.getByRole('heading', { level: 4 }).textContent).toBe('Gale Warning');
    expect(screen.getAllByText(/Block Island Sound/)).toHaveLength(1);
    expect(screen.getByText('Block Island Sound · Zone ANZ236 · NWS')).toBeInTheDocument();
  });
});
